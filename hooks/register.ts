import type { EngineInterface, Register, SessionMessage, Timer } from 'claude-code'

import {
  type Analysis,
  LIVE_DEBOUNCE_MS,
  SYSTEM,
  answersFor,
  analysisBlocks,
  buildRequest,
  NO_PICK,
  cleanRule,
  dataDir,
  ownRuleLines,
  withOwnRule,
  withoutOwnRule,
  fillPlaceholders,
  removeSentences,
  withAdditions,
  withoutAddition,
  quickFor,
  withSentence,
  isPersonPrompt,
  lastReply,
  liveSkipReason,
  parseAnalysis,
  parseReply,
  MODEL_RULES,
  type RuleSection,
  analysisSystem,
  checklistFor,
  parseRuleFile,
  withoutChecklist,
  rulesFor,
  rewriteTiming,
  logLine,
  treeHash,
  withLogLine,
} from './lib.ts'
import { type ElementCache, type Form, type Mode, type ModelSetting, type RuleGroup, type Tab, type View, type WeekJob, coachPane, withStableButtons, withStableForm } from './ui.ts'
import {
  type Editions,
  type FeedbackStore,
  type FetchedPage,
  type ReadState,
  type WeekSource,
  archiveRows,
  mergeEdition,
  DESKTOP_PLIST,
  plistVersion,
  buildWeekRequest,
  editionIds,
  feedbackForPrompt,
  isoWeek,
  newsTitle,
  pageText,
  parseEdition,
  parseWeekSources,
  profilePath,
  releasesText,
  setTake,
  setWhy,
  storyRef,
  vote,
  withNewsTitles,
} from './week.ts'

// /improve <draft>: rewrites the draft for the model this session runs and
// puts the rewrite in the prompt box. Nothing is sent until the person
// presses Enter. /improve alone rewrites the last prompt they sent.
//
// /coach: a pane that reads the draft in the prompt box, checks it against a
// checklist, rewrites it with the reason for each change, and shows the rules
// for the session's model under Settings.
// The rules are kept current by a weekly task on Omar's Mac (refresh/ROUTINE.md),
// which opens a PR when a source page changes; the mod only reads them.
// The Week tab: Claude Week, a weekly digest the Week model writes from the
// source pages the mod fetches; votes and takes on its stories steer the next.

const PANE = 'prompt-coach'
const STORE = {
  mode: 'mode',
  weekEditions: 'weekEditions',
  weekFeedback: 'weekFeedback',
  weekRead: 'weekRead',
  weekJob: 'weekJob',
} as const
/** How long the draft preview waits after typing stops, outside live mode. */
/** How hard the rewrite model thinks about a draft: the rewriteEffort setting (v0.42.0, Omar), low by default since v0.38.0, as a short draft needs little and low answers sooner. */
let rewriteEffort: Effort = 'low'
const EFFORT_CHOICES = ['low', 'medium', 'high'] as const
type Effort = (typeof EFFORT_CHOICES)[number]
const asEffort = (v: unknown): Effort => (EFFORT_CHOICES as readonly unknown[]).includes(v) ? (v as Effort) : 'low'
const PREVIEW_DEBOUNCE_MS = 400
/** How often an open pane checks whether the session's model changed. */
const MODEL_POLL_MS = 5000
/** How often the open pane reads the prompt box. */
const DRAFT_POLL_MS = 1000

let rewriteModel = 'sonnet'
/** The choices plugin.json declares for the two model settings. */
const REWRITE_CHOICES = ['haiku', 'sonnet', 'opus'] as const
const WEEK_CHOICES = ['sonnet', 'opus'] as const
/** Why the pane may not change the model settings, once a change was refused; then they show read-only. */
let settingsReadOnly: string | undefined
let settingsNote = ''
/** Writing an edition means reading and checking many pages, so it defaults to Opus too. */
let weekModel = 'opus'

// The pane's state, shared by the hooks below. A reload starts it afresh;
// mode comes back from $.store.
let isPaneOpen = false
let tab: Tab = 'coach'
let mode: Mode = 'manual'
let draft = ''
let analysis: Analysis | undefined
let analyzedText = ''
/** The prompt last sent; an echo of it in the box (the fill before a send) isn't a new draft. */
let lastSent = ''
// Answers to the rewrite's placeholders, by token; a new analysis starts them afresh.
let typed: Record<string, string> = {}
let picked: Record<string, string> = {}
/** The suggestions added to the rewrite, by index. */
let added: number[] = []
/** Gaps Omar chose to drop (Enter in an empty field): their sentences leave the rewrite until they get an answer. */
let removed: string[] = []
let formGen = 0
/** The rewrite as the person edited it in the pane; undefined until they type in it. */
let edited: string | undefined
/** Quick instructions added to the rewrite on screen, by sentence; a new analysis clears them (they're in the draft it read, if added before). */
let quickOn: string[] = []
/** The rewrite field's text as last drawn, and a count that changes its key whenever the code changes that text. */
let rewriteShown = ''
let rewriteGen = 0
/** Claude's last reply as the last analysis read it: its length, and whether it was cut. Undefined at the start of a conversation. */
let isRunning = false
let status = ''
/** How long the last Rewrite took and whether it hit the prompt cache (v0.52.0); empty until one finishes. */
let timing = ''
let liveCalls = 0
let pauseTimer: Timer | undefined
/** The pane's Buttons per surface, reused between redraws so a press never names a dropped handle. */
const buttons = new Map<string, ElementCache>()
let modelPoll: Timer | undefined
/** Reads the prompt box while the pane is open, so the draft follows typing even where no edit event arrives. */
let draftPoll: Timer | undefined

// What the session's model gives the pane, refreshed when the model changes.
let model = ''
/** False until the pane has loaded the rules and dates once, even for an unknown model. */
let isSynced = false
/** The model that answered the last main turn: the fallback when the session reports none (the Desktop app can). */
let answeredModel = ''
let modelLabel = ''
let hasModelRules = false
/** The shipped rule files as sections, by file name (general.md and each model's), for the rules list under Settings. */
let ruleFiles: Record<string, RuleSection[]> = {}
/** The same files as read, by file name, for the checklist each model gets. */
let ruleTexts: Record<string, string> = {}
/** The model file picked in the rules list; '' follows the session's model. */
let rulesPick = ''
/** The rules list's groups that are open; all start closed. */
let rulesOpen: RuleGroup[] = []
/** Whether Omar opened the quick instruction box; closing the pane closes it. */
let quickOpen = false

// Claude Week. Editions, feedback and read state come back from $.store.
/** How long one source page may take before it counts as unreadable. */
const WEEK_FETCH_MS = 20_000
/** An edition is long JSON, and writing it from nine pages takes minutes. */
const WEEK_MAX_TOKENS = 16_000
const WEEK_TIMEOUT_MS = 540_000
/** How long a reason or take waits after typing stops before it is saved quietly. */
const WEEK_SAVE_MS = 800
type StoredJob = WeekJob & { editionId?: string; raw?: string }
let editions: Editions = {}
let feedback: FeedbackStore = {}
/** The Claude Code version this session runs and the installed Claude Desktop version, read when the pane opens. */
let versions: { code?: string; desktop?: string } = {}
let readState: ReadState = {}
let weekJob: StoredJob = { state: 'idle' }
/** The edition on screen; the newest when unset. */
let weekShown = ''
let weekDetails: string[] = []
let weekTakes: string[] = []
let weekSaves: Record<string, string> = {}
/** True while the Week tab lists the stored editions instead of showing one. */
let weekArchive = false
/** The pages Write reads, for Settings; undefined when week/sources.json couldn't be read. */
let weekSources: WeekSource[] | undefined
/** The reader profile's path (see profilePath), and a line under it in Settings when it was just created or couldn't be. */
let profileFile = ''
let profileNote: string | undefined
/** The mod's data folder in this config (see dataDir), found once. */
let dataFolder = ''
/** Omar's own rules, in rules.md in the data folder: the rules as last read, what the last change did, and a counter that empties the Add field. */
let ownRules: string[] = []
let ownRulesNote: string | undefined
let ruleGen = 0
const weekTimers = new Map<string, Timer>()
/**
 * The redraw log (v0.56.0): every pane draw with what asked for it and whether
 * the tree changed, and every press that reached a handler, written to
 * redraw-<session>.log in the data folder. A press Desktop logs as
 * `ui_press not handled` is missing here; the draws just before it show which
 * redraw changed the tree and so gave the button a new handle.
 */
let redrawLog: string[] = []
let redrawCauses: string[] = []
let redrawFlush: Timer | undefined
const lastTree = new Map<string, string>()
const REDRAW_FLUSH_MS = 2000

export const register: Register = (on, options) => {
  rewriteModel = String(options.rewriteModel ?? 'sonnet')
  weekModel = String(options.weekModel ?? 'opus')
  rewriteEffort = asEffort(options.rewriteEffort)

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'improve',
      description: 'Rewrite a draft prompt for clarity, then edit and send it',
      argumentHint: '[draft prompt]',
      immediate: true,
    })
    await $.command.register({
      name: 'coach',
      description: 'Open the prompt coach pane: checklist, rewrite, reasons and the rules for your model',
      argumentHint: '[live | manual]',
      immediate: true,
    })
    mode = (await $.store.get(STORE.mode)) === 'live' ? 'live' : 'manual'
    // Keys of removed features: statistics (v0.39.0; before v0.11.0, `lessons`; the v0.9.4 layout trial)
    // and the in-pane refresh (v0.40.0, replaced by the weekly routine on the repo).
    for (const key of ['analytics', 'lessons', 'statsLayout', 'pendingRefresh', 'sourceFingerprints']) {
      if ((await $.store.get(key)) !== undefined) await $.store.delete(key)
    }
    await loadWeek($)
    await loadOwnRules($)
    return next(e)
  })

  on('command.run', { command: 'improve' }, async ($, e) => {
    // The reply the draft answers: before the sent prompt for /improve alone, the latest one otherwise.
    const messages = await transcript($)
    const sent = e.args.trim() ? undefined : lastPersonPrompt(messages)
    const draftText = e.args.trim() || sent?.text || ''
    const previous = lastReply(messages, sent?.index)
    if (!draftText) {
      $.ui.toast('Type /improve followed by your draft prompt.')
      return {}
    }

    const sessionModel = await $.session.model()
    const target = rulesFor(sessionModel)
    const rules = await loadRules($, target?.file)
    const targetLabel = target?.label ?? sessionModel

    $.ui.toast(`Rewriting for ${targetLabel}…`)
    const reply = await $.model.complete({
      model: rewriteModel,
      system: SYSTEM,
      prompt: buildRequest(draftText, rules, targetLabel, previous.text),
      maxTokens: 2048,
      timeoutMs: 60_000,
    })

    if (!reply.isAnswered) {
      $.ui.toast(`Rewrite failed: ${reply.reason}. Your draft is unchanged.`)
      return {}
    }
    const parsed = parseReply(reply.text)
    if (!parsed) {
      $.ui.toast('The rewrite came back in an unexpected format. Try again.')
      return {}
    }

    await fillPrompt($, parsed.rewrite)

    // A dim transcript line for the person; Claude does not read $.ui.log.
    const asReply = previous.text ? " (read as a reply to Claude's last message)" : ''
    $.ui.log(`Rewritten for ${targetLabel}${asReply}: ${parsed.notes.join(' · ') || 'no notes'}`)
    // An empty answer prints nothing Claude would read.
    return {}
  })

  on('command.run', { command: 'coach' }, async ($, e) => {
    // Asked now, not at session start: the Desktop app attaches its surface after the session starts.
    if ((await $.session.surfaces()).length === 0) {
      return { text: 'The coach pane needs the terminal or the Desktop app. Use /improve instead.' }
    }
    const arg = e.args.trim().toLowerCase()

    if (arg === 'live' || arg === 'manual') {
      await setMode($, arg)
      tab = 'coach'
      await openPane($)
      return {}
    }
    if (arg) return { text: 'Usage: /coach, /coach live, or /coach manual.' }

    if (isPaneOpen) {
      await $.ui.close({ id: PANE })
      closed()
      return {}
    }
    tab = 'coach'
    await openPane($)
    return {}
  })

  // Only observes: notes which model answered, for when $.session.model() is empty.
  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined && e.usage?.model) {
      answeredModel = e.usage.model
      if (isPaneOpen) void pollModel($)
    }
    return next(e)
  }).catch(($, e, next) => (next.called ? undefined : next(e)))


  // Only observes: if it ever fails, the pane still closes.
  on('ui.close', async ($, e, next) => {
    if (e.id === PANE) {
      logRedraw($, await $.clock.now(), 'close')
      closed()
    }
    return next(e)
  }).catch(($, e, next) => (next.called ? undefined : next(e)))

  // Only observes: a press that reached one of the pane's buttons, for the redraw log. A press on a released
  // handle never gets here (the engine stops it first), so its absence beside Desktop's log line is the sign.
  on('ui.press', async ($, e, next) => {
    if (isPaneOpen) logRedraw($, await $.clock.now(), 'press', { key: e.element, surface: e.surface })
    return next(e)
  }).catch(($, e, next) => (next.called ? undefined : next(e)))

  // Each edit in the prompt box. The hook only notes the draft and resets a
  // timer: it has 50 ms of its own time, so the work runs when typing pauses.
  on('prompt.edit', async ($, e, next) => {
    const r = await next(e)
    if (isPaneOpen) draftChanged($, r.text)
    return r
  })

  // Sending clears the box. (Not `prompt.change`: the Desktop app's bundled
  // Claude Code 2.1.299 doesn't have that event and refuses the whole module.)
  // A prompt sent (Enter or Send) resets the Coach tab once it has entered (v0.51.0, Omar); a dropped one keeps it all.
  // A slash command only clears the draft, as before.
  on('prompt.submit', async ($, e, next) => {
    const result = await next(e)
    if (isPaneOpen && result.drop === undefined) {
      if (e.command) draft = ''
      else resetCoach(e.text)
      redrawPane($, 'submit')
    }
    return result
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    const cache = buttons.get(e.surface) ?? new Map()
    buttons.set(e.surface, cache)
    const R = $.ui.resolve(e)
    const E = withStableButtons(R, cache)
    // Every table names every element, drawing the ones a surface lacks as nothing; mobile has no fields.
    const F = e.surface === 'mobile' ? undefined : withStableForm(R as unknown as Form, cache)

    const now = await $.clock.now()
    // The model whose rules Settings shows: the dropdown's pick, else the session's own file.
    const pickedRules = rulesPick || (rulesFor(model)?.file ?? '')
    const view: View = {
      surface: e.surface,
      columns: e.viewport?.columns,
      tab,
      mode,
      modelLabel,
      hasModelRules,
      draft,
      status,
      timing,
      isRunning,
      analysis,
      filledRewrite: filled(),
      quick: quickList(),
      quickOpen,
      rewriteKey: rewriteKey(),
      typed,
      picked,
      added,
      removed: droppedGaps(),
      formGen,
      // An empty box after sending is not a changed draft.
      isStale: !!analysis && !!draft.trim() && draft.trim() !== analyzedText.trim(),
      ownRules: { path: ownRulesPath(), rules: ownRules, note: ownRulesNote, gen: ruleGen },
      ruleList: {
        general: ruleFiles['general.md'] ?? [],
        models: MODEL_RULES.map(m => ({ ...m, sections: ruleFiles[m.file] ?? [] })),
        picked: pickedRules,
        borrowed: borrowedNote(),
        open: rulesOpen,
      },
      liveCalls,
      settings: {
        rewriteModel,
        rewriteChoices: REWRITE_CHOICES,
        weekChoices: WEEK_CHOICES,
        rewriteEffort,
        effortChoices: EFFORT_CHOICES,
        readOnlyReason: settingsReadOnly,
        note: settingsNote,
      },
      week: weekView($, now),
    }
    const tree = coachPane(E, view, {
      tab: t => {
        tab = t
        redrawPane($, 'tab')
        // Settings lists every rule file and Omar's own; an update or a hand edit may have changed them.
        if (t === 'settings') void Promise.all([loadRuleFiles($), loadOwnRules($)]).then(() => redrawPane($, 'rules-loaded'))
      },
      pickRules: file => {
        rulesPick = file
        redrawPane($)
      },
      toggleRules: group => {
        rulesOpen = rulesOpen.includes(group) ? rulesOpen.filter(g => g !== group) : [...rulesOpen, group]
        redrawPane($)
      },
      mode: m => setMode($, m),
      analyze: () => analyzeNow($),
      apply: () => (analysis ? applyRewrite($, filled()) : undefined),
      toggleQuick: index => toggleQuick($, index),
      toggleQuickBox: () => {
        quickOpen = !quickOpen
        redrawPane($)
      },
      toggleAddition: index => {
        const isAdded = added.includes(index)
        const s = analysis?.additions[index]
        // Once edited, Add and Remove work on the person's text, not the model's rewrite.
        if (edited !== undefined && s) edited = isAdded ? withoutAddition(edited, s.text) : withAdditions(edited, [s], [0])
        added = isAdded ? added.filter(i => i !== index) : [...added, index]
        redrawPane($)
      },
      pick: (token, value) => {
        picked = { ...picked, [token]: value }
        if (value !== NO_PICK) removed = removed.filter(t => t !== token)
        redrawPane($)
      },
      // Each keystroke in the rewrite is only noted, as in the gap fields; Enter redraws.
      editRewrite: value => editRewrite(value),
      submitRewrite: value => {
        editRewrite(value)
        redrawPane($)
      },
      // Each keystroke is only noted: a redraw per key would replace the field being typed in.
      type: (token, value) => {
        typed = { ...typed, [token]: value }
      },
      // Enter with nothing typed or picked means: drop this gap and the sentence around it.
      submitAnswer: (token, value) => {
        typed = { ...typed, [token]: value }
        const hasPick = !!picked[token] && picked[token] !== NO_PICK
        removed = removed.filter(t => t !== token)
        if (!value.trim() && !hasPick) removed = [...removed, token]
        redrawPane($)
      },
      setModel: (field, value) => setModelSetting($, field, value),
      addRule: typed => addOwnRule($, typed),
      removeRule: rule => removeOwnRule($, rule),
      week: {
        write: () => (weekJob.state === 'running' ? undefined : writeEdition($)),
        redo: () => (weekJob.state === 'running' ? undefined : writeEdition($, true)),
        show: id => {
          weekShown = id
          weekArchive = false
          redrawPane($)
        },
        openArchive: () => {
          weekArchive = true
          redrawPane($)
        },
        closeArchive: () => {
          weekArchive = false
          redrawPane($)
        },
        vote: (id, verdict) => voteOn($, id, verdict),
        typeWhy: (id, text) => noteText($, 'why', id, text),
        submitWhy: (id, text) => saveText($, 'why', id, text),
        toggleTake: id => {
          weekTakes = weekTakes.includes(id) ? weekTakes.filter(x => x !== id) : [...weekTakes, id]
          redrawPane($)
        },
        typeTake: (id, text) => noteText($, 'take', id, text),
        submitTake: (id, text) => saveText($, 'take', id, text),
        toggleRead: id => toggleRead($, id),
        toggleDetail: id => {
          weekDetails = weekDetails.includes(id) ? weekDetails.filter(x => x !== id) : [...weekDetails, id]
          redrawPane($)
        },
        askAside: text => askAside($, text),
      },
    }, F)
    // What asked for this draw ("engine" when the mod didn't: a resize, a reload, the pane shown) and whether it changed.
    const hash = treeHash(tree)
    const was = lastTree.get(e.surface)
    lastTree.set(e.surface, hash)
    logRedraw($, now, 'render', {
      cause: redrawCauses.join('+') || 'engine',
      tab,
      surface: e.surface,
      cols: e.viewport?.columns,
      hash,
      changed: was === undefined ? 'first' : was === hash ? 'no' : 'yes',
    })
    redrawCauses = []
    return tree
  })
}

// ---- The pane ----

async function openPane($: EngineInterface): Promise<void> {
  await syncModel($)
  await loadOwnRules($)
  await loadVersions($)
  noteDraft((await $.prompt.read()).text)
  const opened = await $.ui.open({ id: PANE, title: 'Prompt Coach', closeOnEscape: true })
  isPaneOpen = true
  modelPoll?.cancel()
  modelPoll = $.clock.every(MODEL_POLL_MS, () => void pollModel($))
  draftPoll?.cancel()
  draftPoll = $.clock.every(DRAFT_POLL_MS, () => void pollDraft($))
  if (!opened.isPlaced) $.ui.toast(`The coach pane is open but not shown yet: ${opened.reason}`)
  redrawPane($, 'open')
}

/** Asks for a redraw, noting why for the redraw log; `cause` names the suspects, the rest are 'mod'. */
function redrawPane($: EngineInterface, cause = 'mod'): void {
  if (!redrawCauses.includes(cause)) redrawCauses = [...redrawCauses, cause]
  $.ui.invalidate('ui.render')
}

/** Adds a line to the redraw log and writes the file once things go quiet for a moment. */
function logRedraw($: EngineInterface, now: number, what: string, fields: Record<string, string | number | undefined> = {}): void {
  redrawLog = withLogLine(redrawLog, logLine(now, what, fields))
  redrawFlush?.cancel()
  redrawFlush = $.clock.after(REDRAW_FLUSH_MS, () => void flushRedrawLog($))
}

/** Writes the whole log to redraw-<session>.log in the data folder; a failure is left alone, as the log is only a diagnostic. */
async function flushRedrawLog($: EngineInterface): Promise<void> {
  redrawFlush = undefined
  try {
    if (!dataFolder) await loadOwnRules($)
    if (!dataFolder) return
    const session = (await $.session.id()).slice(0, 8)
    await $.fs.write(`${dataFolder}/redraw-${session}.log`, `${redrawLog.join('\n')}\n`)
  } catch {
    // Nothing to tell: the pane works without it.
  }
}

function closed(): void {
  isPaneOpen = false
  lastTree.clear()
  quickOpen = false
  buttons.clear()
  pauseTimer?.cancel()
  modelPoll?.cancel()
  draftPoll?.cancel()
  pauseTimer = undefined
  modelPoll = undefined
  draftPoll = undefined
}

/**
 * Takes `text` from the prompt box as the draft. Once a draft is analyzed, an
 * empty box doesn't clear it: it stays on screen until typing starts (a
 * non-empty, different text). Sending clears it on its own. True when it changed.
 */
function noteDraft(text: string): boolean {
  if (!text.trim() && analysis && draft.trim()) return false
  if (text === draft) return false
  if (!analysis && text.trim() && text === lastSent) return false
  draft = text
  return true
}

/** The prompt box as it is now: a typed change shows at once and wakes Analyze. */
async function pollDraft($: EngineInterface): Promise<void> {
  if (isRunning) return
  if (noteDraft((await $.prompt.read()).text)) redrawPane($, 'pollDraft')
}

function draftChanged($: EngineInterface, text: string): void {
  noteDraft(text)
  pauseTimer?.cancel()
  pauseTimer = $.clock.after(mode === 'live' ? LIVE_DEBOUNCE_MS : PREVIEW_DEBOUNCE_MS, () => void typingPaused($))
}

/** Typing stopped: redraw the preview, and in live mode analyze the draft. */
async function typingPaused($: EngineInterface): Promise<void> {
  if (mode === 'live') {
    const text = (await $.prompt.read()).text
    noteDraft(text)
    const skip = liveSkipReason({ text, lastAnalyzed: analyzedText, isRunning, liveCalls })
    if (!skip) {
      liveCalls += 1
      await analyze($, text)
      return
    }
    // Quiet about drafts already analyzed or still being typed; say why otherwise.
    if (skip.startsWith('Live limit')) status = skip
  }
  redrawPane($, 'typingPaused')
}

async function analyzeNow($: EngineInterface): Promise<void> {
  const text = (await $.prompt.read()).text
  noteDraft(text)
  if (!text.trim()) {
    status = 'Type a draft in the prompt box first.'
    redrawPane($)
    return
  }
  await analyze($, text)
}

async function analyze($: EngineInterface, text: string): Promise<void> {
  if (isRunning) return
  isRunning = true
  await syncModel($)
  status = modelLabel ? `Rewriting for ${modelLabel}…` : 'Rewriting…'
  timing = ''
  redrawPane($)
  const started = await $.clock.now()
  try {
    const file = rulesFor(model)?.file
    const rules = await loadRules($, file)
    // The checklist for this model, read fresh like the rules: the model file's own, else general.md's.
    await loadRuleFiles($)
    const { items } = checklistFor(ruleTexts['general.md'] ?? '', file ? ruleTexts[file] : '')
    const names = items.map(i => i.name)
    const previous = lastReply(await transcript($))
    const reply = await $.model.complete({
      model: rewriteModel,
      system: analysisSystem(items),
      prompt: analysisBlocks(text, rules, modelLabel || 'Claude', previous.text),
      // Judging and rewriting a short draft needs little thinking; low effort answers sooner (v0.38.0).
      effort: rewriteEffort,
      maxTokens: 3000,
      timeoutMs: 90_000,
    })
    if (reply.isAnswered) timing = rewriteTiming((await $.clock.now()) - started, reply.usage)
    if (!reply.isAnswered) {
      status = `Analysis failed: ${reply.reason}. Try again.`
      return
    }
    const parsed = parseAnalysis(reply.text, names)
    if (!parsed) {
      status = 'The analysis came back in an unexpected format. Try again.'
      return
    }
    analysis = parsed
    analyzedText = text
    typed = {}
    picked = {}
    added = []
    removed = []
    edited = undefined
    quickOn = []
    formGen += 1
    status = ''
  } catch (err) {
    status = `Analysis failed: ${err instanceof Error ? err.message : String(err)}`
  } finally {
    isRunning = false
    redrawPane($)
  }
}

/** Apply puts the rewrite in the box; live mode then treats it as analyzed, so it isn't analyzed again. */
/**
 * The rewrite with the chosen suggestions added, the dropped gaps' sentences
 * taken out, and the placeholders answered so far filled in.
 */
function filled(): string {
  if (!analysis) return ''
  const answers = answersFor(analysis.placeholders, typed, picked)
  const base = edited ?? quickOn.reduce(withSentence, withAdditions(analysis.rewrite, analysis.additions, added))
  return fillPlaceholders(removeSentences(base, droppedGaps()), answers)
}

/**
 * The person's own text for the rewrite. It replaces the model's from here on:
 * gaps still in it can be filled, and Add and Remove change it. A suggestion
 * counts as added while its sentence is in the text.
 */
function editRewrite(value: string): void {
  if (!analysis) return
  edited = value
  added = analysis.additions.flatMap((s, i) => (value.includes(s.text) ? [i] : []))
}

/**
 * The rewrite field's key. A field kept under one key keeps the text it was
 * first drawn with, so whenever the text changed since the last drawing (a gap
 * answer, Add, or the person's own typing, which redraws only on Enter or
 * another action), it gets a new key and is drawn afresh with the text.
 */
function rewriteKey(): string {
  const value = filled()
  if (value !== rewriteShown) {
    rewriteShown = value
    rewriteGen += 1
  }
  return `rewrite-${formGen}-${rewriteGen}`
}

/** The session model's quick instructions, from its rule file, else general.md's (read with the other rule files). */
function quickList() {
  const file = rulesFor(model)?.file
  return quickFor(ruleTexts['general.md'] ?? '', file ? ruleTexts[file] : '')
}

/**
 * A quick instruction pressed: with a rewrite on screen it goes into (or comes
 * out of) the rewrite, which Send sends; otherwise into (or out of) the prompt
 * box itself, so the next Rewrite reads it as part of the draft. Pressing it
 * again takes it out.
 */
async function toggleQuick($: EngineInterface, index: number): Promise<void> {
  const item = quickList()[index]
  if (!item) return
  if (analysis) {
    const isOn = edited !== undefined ? edited.includes(item.text) : quickOn.includes(item.text)
    if (edited !== undefined) edited = isOn ? withoutAddition(edited, item.text) : withSentence(edited, item.text)
    else quickOn = isOn ? quickOn.filter(t => t !== item.text) : [...quickOn, item.text]
    redrawPane($)
    return
  }
  const box = (await $.prompt.read()).text
  const next = box.includes(item.text) ? withoutAddition(box, item.text) : withSentence(box, item.text)
  const result = await $.prompt.fill({ text: next, mode: 'replace' })
  if (!result.isFilled) {
    await copyText($, item.text, 'Instruction')
    return
  }
  noteDraft(next)
  redrawPane($)
}

/** The gaps to drop: chosen with an empty Enter and still without an answer (an answer typed since wins). */
function droppedGaps(): string[] {
  if (!analysis) return []
  const answers = answersFor(analysis.placeholders, typed, picked)
  return removed.filter(t => !answers[t])
}

/** Puts the rewrite in the prompt box, then sends it as Omar's own prompt, as Enter would. */
async function applyRewrite($: EngineInterface, rewrite: string): Promise<void> {
  analyzedText = rewrite
  draft = rewrite
  const filled = await $.prompt.fill({ text: rewrite, mode: 'replace' })
  if (!filled.isFilled) {
    // No prompt box to write to (a dialog is open), so nothing is sent.
    await copyText($, rewrite)
    redrawPane($)
    return
  }
  const sent = await $.prompt.submit({ text: rewrite, asUser: true })
  if (sent.drop !== undefined) {
    status = `Not sent: ${sent.drop}. The rewrite is in the prompt box.`
  } else {
    // Sent: empty the box, as Enter does, so the rewrite isn't sent twice, and start the Coach tab afresh (v0.51.0).
    await $.prompt.fill({ text: '', mode: 'replace' })
    resetCoach(rewrite)
  }
  redrawPane($)
}

/** The Coach tab back to its start once a prompt is sent: no draft, rewrite, answers, added suggestions or quick lines. */
function resetCoach(sent: string): void {
  draft = ''
  analysis = undefined
  // Live mode then skips the sent text as already analyzed.
  analyzedText = sent
  lastSent = sent
  typed = {}
  picked = {}
  added = []
  removed = []
  edited = undefined
  quickOn = []
  formGen += 1
  status = ''
  timing = ''
}

async function setMode($: EngineInterface, next: Mode): Promise<void> {
  mode = next
  status = ''
  await $.store.set(STORE.mode, mode)
  redrawPane($)
  // Turning live on with a draft already typed analyzes it once the pause passes.
  if (mode === 'live' && isPaneOpen) draftChanged($, (await $.prompt.read()).text)
}

/**
 * Changes a model setting as /config would: `$.config.set` on the plugin's
 * own userConfig row. Claude Code saves it to the user settings and reloads
 * the mod, which then reads the new value. A refusal or an error turns the
 * model settings read-only in the pane, with the reason.
 */
async function setModelSetting($: EngineInterface, field: ModelSetting, value: string): Promise<void> {
  const label = { rewriteModel: 'Rewrite model', rewriteEffort: 'Rewrite effort', weekModel: 'News model' }[field]
  try {
    const result = await $.config.set({ key: `prompt-coach.${field}`, value })
    if (result.deny !== undefined) {
      settingsReadOnly = result.deny
    } else {
      // Also take it now, in case the reload that applies it comes later.
      if (field === 'rewriteModel') rewriteModel = String(result.value)
      else if (field === 'rewriteEffort') rewriteEffort = asEffort(result.value)
      else weekModel = String(result.value)
      settingsNote = `${label} set to ${String(result.value)}. Saved to your settings, like /config.`
    }
  } catch (err) {
    settingsReadOnly = err instanceof Error ? err.message : String(err)
  }
  redrawPane($)
}

async function pollModel($: EngineInterface): Promise<void> {
  if (await syncModel($)) redrawPane($, 'pollModel')
}

/** Reads the session's model and, when it changed, its label, rules and rules date. True when it changed. */
async function syncModel($: EngineInterface): Promise<boolean> {
  const current = (await $.session.model()) || answeredModel
  if (isSynced && current === model) return false
  isSynced = true
  model = current
  const target = rulesFor(current)
  modelLabel = target?.model ?? current
  hasModelRules = !!target
  await loadRuleFiles($)
  return true
}

// ---- Claude Week ----

async function loadWeek($: EngineInterface): Promise<void> {
  editions = asRecord(await $.store.get(STORE.weekEditions)) as Editions
  // Editions written before v0.41.0 are titled Claude Week NN; renamed once to News NN, the only change ever made to a stored edition.
  const renamed = withNewsTitles(editions)
  if (renamed.changed) {
    editions = renamed.editions
    await $.store.set(STORE.weekEditions, editions)
  }
  feedback = asRecord(await $.store.get(STORE.weekFeedback)) as FeedbackStore
  readState = asRecord(await $.store.get(STORE.weekRead)) as ReadState
  try {
    weekSources = parseWeekSources(await $.fs.read(`${$.plugin.root}/week/sources.json`))
  } catch {
    weekSources = undefined
  }
  await ensureProfile($)
  // A take box with text in it opens with the edition.
  weekTakes = Object.values(feedback).filter(f => f.take).map(f => f.story_id)
  // Only a failure is kept; one still running when the session ended never came back.
  const job = asRecord(await $.store.get(STORE.weekJob)) as Partial<StoredJob>
  if (job.state === 'failed') {
    const failed = job as Extract<StoredJob, { state: 'failed' }>
    weekJob = { ...failed, title: newsTitle(failed.title) }
  }
  else if (job.state === 'running') {
    weekJob = { state: 'failed', title: newsTitle(job.title ?? 'News'), editionId: job.editionId, reason: 'the session ended before the edition was ready.' }
    await $.store.set(STORE.weekJob, weekJob)
  } else weekJob = { state: 'idle' }
}

/**
 * Finds the reader profile in the mod's data folder and, only when there is
 * no file there, starts one from week/profile.example.yaml. An existing
 * profile is never written.
 */
async function ensureProfile($: EngineInterface): Promise<void> {
  try {
    profileFile = profilePath($.plugin.root, $.plugin.name, await configDir($))
    if (await $.fs.exists(profileFile)) {
      profileNote = undefined
      return
    }
    await $.fs.write(profileFile, await $.fs.read(`${$.plugin.root}/week/profile.example.yaml`))
    profileNote = 'A blank profile was created here. Fill it in before the next Write.'
  } catch (err) {
    profileNote = `Couldn't create it: ${err instanceof Error ? err.message : String(err)}`
  }
}

/** The Claude config this session runs in: CLAUDE_CONFIG_DIR, or ~/.claude. */
async function configDir($: EngineInterface): Promise<string> {
  return (await $.env.get('CLAUDE_CONFIG_DIR')) || `${(await $.env.get('HOME')) ?? '~'}/.claude`
}

// ---- Your own rules ----

/** rules.md in the mod's data folder; '' until the folder is found. */
function ownRulesPath(): string {
  return dataFolder ? `${dataFolder}/rules.md` : ''
}

/**
 * Reads Omar's own rules from the data folder, for the analysis and for
 * Settings. No file means no rules: it's written only when a first rule is
 * added, so the mod ships no rules of anyone's.
 */
async function loadOwnRules($: EngineInterface): Promise<string> {
  if (!dataFolder) {
    try {
      dataFolder = dataDir($.plugin.root, $.plugin.name, await configDir($))
    } catch {
      return ''
    }
  }
  const md = await readOr($, ownRulesPath())
  ownRules = ownRuleLines(md)
  return md
}

async function addOwnRule($: EngineInterface, typed: string): Promise<void> {
  const rule = cleanRule(typed)
  if (!rule) return
  const md = await loadOwnRules($)
  if (ownRules.includes(rule)) ownRulesNote = 'That rule is already in your rules.'
  else await saveOwnRules($, withOwnRule(md, rule), 'Added. It applies from the next analysis.')
  ruleGen += 1
  redrawPane($)
}

async function removeOwnRule($: EngineInterface, rule: string): Promise<void> {
  await saveOwnRules($, withoutOwnRule(await loadOwnRules($), rule), 'Removed.')
  redrawPane($)
}

async function saveOwnRules($: EngineInterface, md: string, done: string): Promise<void> {
  try {
    if (!ownRulesPath()) throw new Error("the mod's data folder wasn't found")
    await $.fs.write(ownRulesPath(), md)
    ownRules = ownRuleLines(md)
    ownRulesNote = done
  } catch (err) {
    ownRulesNote = `Not saved: ${message(err)}`
  }
}

function weekView($: EngineInterface, now: number): View['week'] {
  const week = isoWeek(now)
  const ids = editionIds(editions)
  return {
    edition: editions[weekShown] ?? editions[ids[0] ?? ''],
    editionIds: ids,
    currentId: week.id,
    currentTitle: week.title,
    versions,
    feedback,
    read: readState,
    details: weekDetails,
    takes: weekTakes,
    saves: weekSaves,
    job: weekJob,
    weekModel,
    profilePath: profileFile,
    profileNote,
    sources: weekSources,
    archive: weekArchive,
    archiveRows: archiveRows(editions, feedback, readState),
  }
}

/**
 * Writes this week's edition: fetches every page in week/sources.json (as
 * `$.http.fetch`, so no tool call and no permission prompt), then one
 * Week model request with week/edition-prompt.md as its system prompt and the
 * reader profile, the last four editions' feedback and the pages' text.
 */
/**
 * The versions the News tab shows. Claude Code's is the engine this session
 * runs (in Desktop, the copy Desktop bundles). Desktop passes its own version
 * to the engine it starts; elsewhere (a terminal session on a Mac) the app's
 * Info.plist gives the installed one, if any.
 */
async function loadVersions($: EngineInterface): Promise<void> {
  const code = await $.session.version().then(v => v.base ?? v.version).catch(() => undefined)
  let desktop = await $.env.get('CLAUDE_CODE_DESKTOP_APP_VERSION')
  if (!desktop) desktop = await $.fs.read(DESKTOP_PLIST).then(plistVersion, () => undefined)
  versions = { code: code || undefined, desktop: desktop || undefined }
}

/**
 * Writes this ISO week's edition. With `update` (the Week tab's Rewrite, run at
 * once since v0.33.1), a stored one is written again from today's pages and merged in
 * (`mergeEdition`): it keeps every story, vote, reason, take and read mark, and
 * gains only the stories it doesn't have yet. It is never deleted (v0.33.0).
 */
async function writeEdition($: EngineInterface, update = false): Promise<void> {
  const now = await $.clock.now()
  const week = isoWeek(now)
  if (editions[week.id] && !update) {
    weekShown = week.id
    redrawPane($)
    return
  }
  const progress = (text: string) => {
    weekJob = { state: 'running', title: week.title, startedAt: now, progress: text, editionId: week.id }
    redrawPane($)
  }
  const root = $.plugin.root
  try {
    progress('Reading the source pages…')
    const system = await $.fs.read(`${root}/week/edition-prompt.md`)
    if (!profileFile) await ensureProfile($)
    const profile = await $.fs.read(profileFile).catch(() => {
      throw new Error(`couldn't read your reader profile at ${profileFile}`)
    })
    const sources = parseWeekSources(await $.fs.read(`${root}/week/sources.json`))
    let done = 0
    const pages = await Promise.all(
      sources.map(async src => {
        const page = await fetchSource($, src, now)
        done += 1
        progress(`Reading the source pages (${done} of ${sources.length})…`)
        return page
      }),
    )
    const unread = pages.filter(p => 'error' in p).length
    if (unread === pages.length) throw new Error('none of the source pages could be read')
    progress(`Writing with ${weekModel} from ${pages.length - unread} of ${pages.length} pages. This takes a few minutes.`)
    const reply = await $.model.complete({
      model: weekModel,
      system,
      prompt: buildWeekRequest(profile, feedbackForPrompt(feedback), week, pages),
      maxTokens: WEEK_MAX_TOKENS,
      timeoutMs: WEEK_TIMEOUT_MS,
    })
    if (!reply.isAnswered) throw new Error(`the model did not answer (${reply.reason})`)
    const parsed = parseEdition(reply.text, week.id)
    if ('reason' in parsed) {
      weekJob = { state: 'failed', title: week.title, editionId: week.id, reason: `the answer couldn't be read as an edition: ${parsed.reason}.`, raw: reply.text.slice(0, 20_000) }
    } else {
      const old = update ? editions[week.id] : undefined
      const merged = old ? mergeEdition(old, parsed.edition) : { edition: parsed.edition, added: 0, filled: 0 }
      if (!old || merged.added || merged.filled) {
        await $.store.set(STORE.weekEditions, { ...editions, [week.id]: merged.edition })
        editions = { ...editions, [week.id]: merged.edition }
      }
      weekShown = week.id
      weekJob = { state: 'idle' }
      $.ui.toast(
        !old
          ? `${parsed.edition.title} is ready in the coach pane's News tab.`
          : merged.added
            ? `Added ${merged.added} new ${merged.added === 1 ? 'story' : 'stories'} to ${old.title}.`
            : merged.filled
              ? `No new stories for ${old.title}; added sources to ${merged.filled} that had none.`
              : `No new stories for ${old.title}; it's unchanged.`,
      )
    }
  } catch (err) {
    weekJob = { state: 'failed', title: week.title, editionId: week.id, reason: message(err) }
  }
  if (weekJob.state === 'idle') await $.store.delete(STORE.weekJob)
  else await $.store.set(STORE.weekJob, weekJob)
  redrawPane($)
}

/** One source page as the writer reads it: its text, or why it couldn't be read (an HTTP error, or no answer in 20 seconds). */
async function fetchSource($: EngineInterface, src: WeekSource, now: number): Promise<FetchedPage> {
  const page = { tier: src.tier, label: src.label, url: src.link ?? src.url }
  let timer: Timer | undefined
  try {
    const late = new Promise<never>((_, reject) => {
      timer = $.clock.after(WEEK_FETCH_MS, () => reject(new Error(`no answer in ${WEEK_FETCH_MS / 1000} seconds`)))
    })
    const res = await Promise.race([$.http.fetch(src.url), late])
    if (!res.ok) return { ...page, error: `HTTP ${res.status}` }
    return { ...page, text: src.kind === 'github-releases' ? releasesText(res.text, now) : pageText(res.text, src.url) }
  } catch (err) {
    return { ...page, error: message(err) }
  } finally {
    timer?.cancel()
  }
}

async function voteOn($: EngineInterface, id: string, verdict: 'up' | 'down'): Promise<void> {
  const ref = storyRef(editions, id)
  if (!ref) return
  // A reason still being typed was about the old vote.
  weekTimers.get(`why:${id}`)?.cancel()
  weekTimers.delete(`why:${id}`)
  feedback = vote(feedback, ref, verdict, stamp(await $.clock.now()))
  await saveFeedback($, id, true)
}

/** A keystroke in a reason or take field: noted, and saved quietly once typing pauses. No redraw. */
function noteText($: EngineInterface, kind: 'why' | 'take', id: string, text: string): void {
  const k = `${kind}:${id}`
  weekTimers.get(k)?.cancel()
  weekTimers.set(k, $.clock.after(WEEK_SAVE_MS, () => void applyText($, kind, id, text, false)))
}

/** Enter in a reason or take field: saved now, and the pane redraws with the result. */
async function saveText($: EngineInterface, kind: 'why' | 'take', id: string, text: string): Promise<void> {
  weekTimers.get(`${kind}:${id}`)?.cancel()
  await applyText($, kind, id, text, true)
}

async function applyText($: EngineInterface, kind: 'why' | 'take', id: string, text: string, redraw: boolean): Promise<void> {
  weekTimers.delete(`${kind}:${id}`)
  const ref = storyRef(editions, id)
  if (!ref) return
  const now = stamp(await $.clock.now())
  const next = kind === 'why' ? setWhy(feedback, ref, text, now) : setTake(feedback, ref, text, now)
  if (next === feedback) {
    if (redraw) redrawPane($)
    return
  }
  feedback = next
  await saveFeedback($, id, redraw)
}

/** Writes all feedback and notes the result under the story: Saving…, then Saved or Not saved with the reason. */
async function saveFeedback($: EngineInterface, id: string, redraw: boolean): Promise<void> {
  weekSaves = { ...weekSaves, [id]: 'Saving…' }
  if (redraw) redrawPane($)
  try {
    await $.store.set(STORE.weekFeedback, feedback)
    weekSaves = { ...weekSaves, [id]: 'Saved' }
  } catch (err) {
    weekSaves = { ...weekSaves, [id]: `Not saved: ${message(err)}` }
  }
  if (redraw) redrawPane($)
}

async function toggleRead($: EngineInterface, id: string): Promise<void> {
  const { [id]: was, ...rest } = readState
  readState = was ? rest : { ...readState, [id]: true }
  await $.store.set(STORE.weekRead, readState)
  redrawPane($)
}

/**
 * Puts `/btw <text>` in the prompt box, so Enter opens the side chat. A mod
 * can't open it itself: in Desktop the app draws /btw, not the engine, so
 * `$.command.run` finds no /btw in the session. When the box can't take the
 * text (a dialog is open), it goes on the clipboard and a toast says so.
 */
async function askAside($: EngineInterface, text: string): Promise<void> {
  const btw = `/btw ${text}`
  // Only fills; Omar sends it (v0.31.1, which dropped v0.30.1's leading-space trial), with no toast (v0.33.4).
  const filled = await $.prompt.fill({ text: btw, mode: 'replace' })
  if (filled.isFilled) return
  const copied = await $.ui.copy({ text: btw })
  $.ui.toast(
    copied.isCopied
      ? "Couldn't put the side question in the prompt box, so it's on the clipboard: paste it there and press Enter."
      : "Couldn't put the side question in the prompt box or on the clipboard.",
  )
}

/** An ISO time to the second, as feedback records carry it. */
function stamp(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

// ---- Shared ----

async function fillPrompt($: EngineInterface, text: string, what = 'Rewrite'): Promise<void> {
  const filled = await $.prompt.fill({ text, mode: 'replace' })
  if (!filled.isFilled) {
    // No prompt box to write to (a dialog is open): put it on the clipboard.
    await copyText($, text, what)
  }
}

async function copyText($: EngineInterface, text: string, what = 'Rewrite'): Promise<void> {
  const copied = await $.ui.copy({ text })
  $.ui.toast(copied.isCopied ? `${what} copied to the clipboard.` : `Could not place the ${what.toLowerCase()}.`)
}

/** The conversation so far, or none when it can't be read: the coach then works as at the start of a conversation. */
async function transcript($: EngineInterface): Promise<SessionMessage[]> {
  try {
    const messages = await $.session.messages()
    return Array.isArray(messages) ? messages : []
  } catch {
    return []
  }
}

/** The last prompt the person sent and its row, or undefined when there is none. */
function lastPersonPrompt(messages: SessionMessage[]): { text: string; index: number } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m && isPersonPrompt(m)) return { text: m.text.trim(), index: i }
  }
  return undefined
}

/** When the session's model has no file of its own and borrows an older one's: "No rules file for Opus 6 yet; it uses Opus 5.5's." */
function borrowedNote(): string {
  const target = rulesFor(model)
  return target?.isBorrowed ? `No rules file for ${target.model} yet; it uses ${target.label}'s.` : ''
}

/** Reads general.md and every model's rule file as sections, for the rules list; a file that can't be read lists nothing. */
async function loadRuleFiles($: EngineInterface): Promise<void> {
  const dir = `${$.plugin.root}/rules`
  const files = ['general.md', ...MODEL_RULES.map(m => m.file)]
  const read = await Promise.all(files.map(async f => [f, await readOr($, `${dir}/${f}`)] as const))
  ruleTexts = Object.fromEntries(read)
  ruleFiles = Object.fromEntries(read.map(([f, md]) => [f, parseRuleFile(md)]))
}

/** The general rules, the session model's own rules when there is a file for it, then Omar's own from the data folder. */
async function loadRules($: EngineInterface, file: string | undefined): Promise<string> {
  const dir = `${$.plugin.root}/rules`
  const parts = [withoutChecklist(await $.fs.read(`${dir}/general.md`))]
  if (file) parts.push(withoutChecklist(await readOr($, `${dir}/${file}`)))
  parts.push(await loadOwnRules($))
  return parts.filter(Boolean).join('\n\n')
}

/** A file's text, or '' when it can't be read. */
async function readOr($: EngineInterface, path: string): Promise<string> {
  try {
    return await $.fs.read(path)
  } catch {
    return ''
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
