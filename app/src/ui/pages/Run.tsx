import { useEffect } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import type { Block, Format, WorkoutLog } from '../../domain/types';
import type { Cue, TimerEvent, TimerState } from '../../domain/timer';
import { addPoolWorkout, clearTodayWorkout, state, update } from '../../state/store';
import {
  appendLiveBlock,
  clearRunSession,
  dispatchRun,
  dispatchWarmup,
  finishTimeFor,
  runSession,
  setLiveRegion,
  STALE_RUN_MS,
  updateRunDraft,
} from '../../state/run';
import { workoutRegion } from '../../domain/vasa/pool';
import { regionForDate } from '../../domain/vasa/region';
import { LiveBlockPicker } from '../components/LiveBlockPicker';
import { WARMUP_TARGET_OPTIONS_MIN, createWarmup, type WarmupEvent } from '../../domain/warmup';
import { resumeAudio, playCue } from '../audio';
import { vibrateForCue } from '../vibrate';
import { acquireWakeLock, releaseWakeLock } from '../wakelock';
import { formatClock, movementLine, strengthSuggestionLine, uid } from '../helpers';
import { resultsFromDraft, sessionRpeFor, setRpe } from '../resultsDraft';
import { recommendedRestSec } from '../../domain/program/rest';
import { ResultsForm } from '../components/ResultsForm';
import { BlockLogDetails, SetEntry } from '../components/SetEntry';

function phaseHeading(format: Format, block: Block, timer: TimerState): string {
  const phase = timer.phase;
  switch (format) {
    case 'strength': {
      const set = phase.setIndex ?? 1;
      if (block.openSets) return phase.kind === 'rest' ? `Rest · after set ${set}` : `Set ${set}`;
      const count = phase.setCount ?? block.sets ?? 1;
      return phase.kind === 'rest'
        ? `Rest · after set ${set} of ${count}`
        : `Set ${set} of ${count}`;
    }
    case 'emom': {
      const round = phase.round ?? 1;
      const count = phase.roundCount ?? block.rounds ?? 1;
      return `Round ${round} of ${count}`;
    }
    case 'tabata':
    case 'interval': {
      const count = phase.roundCount ?? block.rounds ?? 1;
      if (phase.round === undefined) return phase.kind === 'rest' ? 'Rest' : 'Work';
      return phase.kind === 'rest'
        ? `Rest · round ${phase.round} of ${count}`
        : `Round ${phase.round} of ${count}`;
    }
    case 'amrap':
      return 'AMRAP';
    case 'rounds':
      return block.rounds
        ? `Round ${timer.roundsDone + 1} of ${block.rounds}`
        : `Round ${timer.roundsDone + 1}`;
    case 'chipper': {
      const idx = timer._chipperIndex ?? 0;
      return `Movement ${idx + 1} of ${block.movements.length}`;
    }
    case 'death_by':
      return phase.repsDue !== undefined
        ? `Minute ${phase.repsDue} — ${phase.repsDue} reps`
        : phase.label;
  }
}

function playCues(cues: Cue[], soundOn: boolean, vibrateOn: boolean): void {
  for (const cue of cues) {
    if (soundOn) playCue(cue);
    if (vibrateOn) vibrateForCue(cue.type);
  }
}

export function Run() {
  const location = useLocation();
  const session = runSession.value;
  const appState = state.value!;

  useEffect(() => {
    if (!session) location.route('/', true);
  }, [session]);

  useEffect(() => {
    const id = setInterval(() => {
      const s = runSession.value;
      if (!s) return;
      if (s.timer.status === 'idle' && s.warmup?.running) {
        const cues = dispatchWarmup({ type: 'tick', now: Date.now() });
        playCues(cues, appState.settings.soundOn, appState.settings.vibrateOn);
        return;
      }
      if (s.timer.status !== 'running') return;
      const timer = dispatchRun({ type: 'tick', now: Date.now() });
      if (timer)
        playCues(timer.pendingCues, appState.settings.soundOn, appState.settings.vibrateOn);
    }, 100);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    return () => releaseWakeLock();
  }, []);

  useEffect(() => {
    function handler(e: BeforeUnloadEvent) {
      const status = runSession.value?.timer.status;
      if (status && status !== 'finished' && status !== 'idle') {
        e.preventDefault();
        e.returnValue = '';
      }
    }
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, []);

  useEffect(() => {
    if (session && session.timer.status === 'finished') {
      releaseWakeLock();
    }
  }, [session?.timer.status]);

  // Live open-sets rest counts down the recommended rest for the set just
  // done (movement type x its hardest entered RPE), re-derived as RPE is
  // typed in during the rest.
  const restBlock = session?.workoutSnapshot.blocks[session.timer.blockIndex];
  const restTargetMs =
    session && restBlock?.openSets && session.timer.phase.kind === 'rest'
      ? recommendedRestSec(
          restBlock.movements
            .map((bm) => appState.movements.find((m) => m.id === bm.movementId))
            .filter((m) => m !== undefined),
          setRpe(session.draft, session.timer.blockIndex, session.timer.phase.setIndex ?? 1),
        ) * 1000
      : undefined;
  useEffect(() => {
    if (restTargetMs === undefined || restTargetMs === session?.timer.phase.durationMs) return;
    dispatchRun({ type: 'setRest', ms: restTargetMs, now: Date.now() });
  }, [restTargetMs, session?.timer.phase.durationMs]);

  if (!session) return null;

  function fire(type: Exclude<TimerEvent['type'], 'appendBlock' | 'setRest'>) {
    const timer = dispatchRun({ type, now: Date.now() });
    if (timer) playCues(timer.pendingCues, appState.settings.soundOn, appState.settings.vibrateOn);
  }

  function handleStart() {
    resumeAudio();
    if (appState.settings.keepScreenOn) void acquireWakeLock();
    // Starting the workout ends the warm-up clock (its elapsed time is kept).
    if (session?.warmup?.running) dispatchWarmup({ type: 'pause', now: Date.now() });
    fire('start');
  }

  function handleFinishEarly() {
    const status = session!.timer.status;
    if (status !== 'finished' && status !== 'awaiting-block') {
      if (!confirm('Finish this workout now? Any remaining blocks will be skipped.')) return;
    }
    fire('finish');
  }

  function handleAbandon() {
    if (!confirm('Abandon this workout without saving a log?')) return;
    releaseWakeLock();
    clearRunSession();
    location.route('/', true);
  }

  async function handleSave() {
    if (!session) return;
    if (session.live) {
      if (session.workoutSnapshot.blocks.length === 0) {
        // Nothing was entered: there's no workout to log or add to the pool.
        clearRunSession();
        location.route('/', true);
        return;
      }
      // Every live workout joins the pool, so it can be found and repeated.
      await addPoolWorkout(session.workoutSnapshot);
    }
    const results = resultsFromDraft(session.draft.movements);
    const log: WorkoutLog = {
      id: uid('log'),
      poolWorkoutId: session.poolWorkoutId,
      workoutSnapshot: session.workoutSnapshot,
      startedAt: session.startedAt,
      finishedAt: finishTimeFor(session),
      score: session.draft.score.trim() || undefined,
      results,
      notes: session.draft.notes.trim() || undefined,
      rpe: sessionRpeFor(session.draft.rpe, results),
      blockOutcomes:
        session.draft.blockOutcomes.length > 0 ? session.draft.blockOutcomes : undefined,
    };
    await update((s) => ({ ...s, logs: [...s.logs, log] }));
    clearTodayWorkout();
    clearRunSession();
    location.route('/history', true);
  }

  const { timer, workoutSnapshot } = session;
  const block = workoutSnapshot.blocks[timer.blockIndex];

  // ---- idle: pre-start summary + warm-up stopwatch ----
  if (timer.status === 'idle') {
    const warmup = session.warmup ?? createWarmup();
    const targetReached = warmup.elapsedMs >= warmup.targetMs;
    function fireWarmup(event: WarmupEvent) {
      if (event.type === 'start') {
        resumeAudio();
        if (appState.settings.keepScreenOn) void acquireWakeLock();
      }
      const cues = dispatchWarmup(event);
      playCues(cues, appState.settings.soundOn, appState.settings.vibrateOn);
    }
    return (
      <div class="run-screen">
        <div class="run-top">
          <button class="btn btn-ghost" onClick={handleAbandon}>
            Cancel
          </button>
          <span class="muted">{workoutSnapshot.name}</span>
          <span class="run-top-spacer" />
        </div>
        <div class="run-body">
          <p class="run-phase-label">Ready</p>
          {session.live ? (
            <p>Live workout · pick each block&rsquo;s movements as you go</p>
          ) : (
            <p>
              {workoutSnapshot.blocks.length} block
              {workoutSnapshot.blocks.length === 1 ? '' : 's'}
            </p>
          )}
          {workoutSnapshot.notes && <p class="muted run-notes">{workoutSnapshot.notes}</p>}

          <section class="warmup-card" aria-label="Warm-up stopwatch">
            <p class="run-phase-label">Warm-up</p>
            <p class="run-timer warmup-clock" data-testid="warmup-clock">
              {formatClock(warmup.elapsedMs)}
            </p>
            <p class="muted">
              {targetReached
                ? `Target reached (${formatClock(warmup.targetMs)}) · bell rung`
                : `Bell at ${formatClock(warmup.targetMs)}`}
            </p>
            <div class="chip-row warmup-targets" role="group" aria-label="Warm-up target">
              {WARMUP_TARGET_OPTIONS_MIN.map((min) => {
                const targetMs = min * 60 * 1000;
                return (
                  <button
                    key={min}
                    type="button"
                    class={`chip-toggle${warmup.targetMs === targetMs ? ' active' : ''}`}
                    aria-pressed={warmup.targetMs === targetMs}
                    onClick={() => fireWarmup({ type: 'setTarget', targetMs })}
                  >
                    {min} min
                  </button>
                );
              })}
            </div>
            <div class="warmup-controls">
              <button
                type="button"
                class="btn btn-big"
                onClick={() =>
                  fireWarmup(
                    warmup.running
                      ? { type: 'pause', now: Date.now() }
                      : { type: 'start', now: Date.now() },
                  )
                }
              >
                {warmup.running
                  ? 'Pause warm-up'
                  : warmup.elapsedMs > 0
                    ? 'Resume warm-up'
                    : 'Start warm-up'}
              </button>
              <button
                type="button"
                class="btn"
                onClick={() => fireWarmup({ type: 'reset' })}
                disabled={warmup.elapsedMs === 0 && !warmup.running}
              >
                Reset
              </button>
            </div>
          </section>
        </div>
        <div class="run-controls">
          <button class="btn btn-primary btn-big" onClick={handleStart}>
            Start workout
          </button>
        </div>
      </div>
    );
  }

  // ---- finished: results form ----
  if (timer.status === 'finished') {
    const finishAt = finishTimeFor(session);
    const savedAsOf =
      Date.now() - Date.parse(finishAt) >= STALE_RUN_MS
        ? new Date(finishAt).toLocaleString(undefined, {
            weekday: 'short',
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
          })
        : null;
    return (
      <div class="run-screen">
        <div class="run-top">
          <span class="page-title" style="font-size:1.2rem">
            Log results
          </span>
        </div>
        <ResultsForm
          snapshot={workoutSnapshot}
          draft={session.draft}
          onChange={(next) => updateRunDraft(() => next)}
          settings={appState.settings}
          movements={appState.movements}
        />
        <div class="stack" style="padding-bottom:1rem">
          {savedAsOf && (
            <p class="muted">Will be logged as finished {savedAsOf}, when the workout ended.</p>
          )}
          <button class="btn btn-primary btn-big btn-block" onClick={() => void handleSave()}>
            {session.live && workoutSnapshot.blocks.length === 0 ? 'Done' : 'Save'}
          </button>
        </div>
      </div>
    );
  }

  // ---- live workout: pick the next block's movements ----
  if (timer.status === 'awaiting-block') {
    return (
      <LiveBlockPicker
        appState={appState}
        blockNumber={workoutSnapshot.blocks.length + 1}
        region={workoutRegion(workoutSnapshot) ?? regionForDate(new Date())}
        onRegion={setLiveRegion}
        onBegin={(next) => {
          const t = appendLiveBlock(appState, next);
          if (t) playCues(t.pendingCues, appState.settings.soundOn, appState.settings.vibrateOn);
        }}
        onFinish={() => fire('finish')}
      />
    );
  }

  // ---- between blocks: "Next: ..." screen ----
  if (timer.status === 'between-blocks') {
    return (
      <div class="run-screen">
        <div class="run-top">
          <button class="btn btn-ghost" onClick={handleFinishEarly}>
            Finish
          </button>
          <span class="muted">{workoutSnapshot.name}</span>
          <span class="run-top-spacer" />
        </div>
        <div class="run-body next-block-card">
          <p class="run-phase-label">Next: {block?.title || `Block ${timer.blockIndex + 1}`}</p>
          {block && (
            <div class="stack" style="text-align:left;width:100%">
              {block.movements.map((bm, i) => (
                <div class="movement-line" key={i}>
                  {block.format === 'strength'
                    ? strengthSuggestionLine(appState, block, bm)
                    : movementLine(appState, bm)}
                </div>
              ))}
            </div>
          )}
        </div>
        <div class="run-controls">
          <button class="btn btn-primary btn-big" onClick={() => fire('next')}>
            Begin
          </button>
        </div>
      </div>
    );
  }

  // ---- running / paused ----
  if (!block) return null;
  const format = block.format;
  const running = timer.status === 'running';
  const heading = phaseHeading(format, block, timer);
  const clock =
    timer.phase.overtimeMs !== undefined
      ? `+${formatClock(timer.phase.overtimeMs)}`
      : timer.phase.remainingMs !== undefined
        ? formatClock(timer.phase.remainingMs)
        : formatClock(timer.phase.elapsedMs);
  const currentMovements = block.movements.filter((bm) =>
    timer.phase.movementIds.includes(bm.movementId),
  );

  const canRoundDone = format === 'amrap' || format === 'rounds';
  const openSets = format === 'strength' && !!block.openSets;
  const canNext =
    format === 'chipper' || (format === 'strength' && (timer.phase.kind === 'work' || openSets));
  const nextLabel =
    format === 'chipper'
      ? 'Next Movement'
      : timer.phase.kind === 'rest'
        ? `Start set ${(timer.phase.setIndex ?? 0) + 1}`
        : 'Set Done';
  const canFail = format === 'death_by';
  const canSkipBlock = format !== 'death_by' && !openSets;
  // Pause/Resume is the headline button when it's the only thing to tap:
  // while paused (the other actions are disabled) or for formats with no
  // manual "done" action.
  const pauseIsPrimary = !running || !(canNext || canRoundDone || canFail);
  // While paused the other actions are disabled, so only Resume stays big.
  const big = running ? ' btn-big' : '';
  const pauseButton = (
    <button
      class={pauseIsPrimary ? `btn btn-big${running ? '' : ' btn-primary'}` : 'btn'}
      onClick={() => fire(running ? 'pause' : 'resume')}
    >
      {running ? 'Pause' : 'Resume'}
    </button>
  );

  return (
    <div class="run-screen">
      <div class="run-top">
        <button class="btn btn-ghost" onClick={handleFinishEarly}>
          Finish
        </button>
        <span class="muted">
          {session.live
            ? block.title || `Block ${timer.blockIndex + 1}`
            : `Block ${timer.blockIndex + 1} of ${workoutSnapshot.blocks.length}`}
        </span>
        <span class="run-top-spacer" />
      </div>
      <div class="run-body">
        <p class="run-phase-label">{heading}</p>
        <p class="run-timer">{clock}</p>
        {openSets && timer.phase.kind === 'rest' && timer.phase.durationMs !== undefined && (
          <p class="muted" data-testid="rest-target">
            {timer.phase.overtimeMs !== undefined ? 'Rested' : 'Recommended rest'}{' '}
            {formatClock(timer.phase.durationMs)}
          </p>
        )}
        {(format === 'amrap' || format === 'rounds') && (
          <p class="run-rounds">Rounds completed: {timer.roundsDone}</p>
        )}
        <div class="run-movements">
          {(currentMovements.length > 0 ? currentMovements : block.movements).map((bm, i) => (
            <div key={i}>
              {format === 'strength'
                ? strengthSuggestionLine(appState, block, bm)
                : movementLine(appState, bm)}
            </div>
          ))}
        </div>
        {format === 'strength' && (
          <SetEntry
            appState={appState}
            block={block}
            blockIndex={timer.blockIndex}
            currentSet={timer.phase.setIndex ?? 1}
            draft={session.draft}
            onChange={(next) => updateRunDraft(() => next)}
          />
        )}
        {format !== 'strength' && (
          <BlockLogDetails
            appState={appState}
            block={block}
            blockIndex={timer.blockIndex}
            draft={session.draft}
            onChange={(next) => updateRunDraft(() => next)}
          />
        )}
        {!running && <p class="status-pill">Paused</p>}
        {!running && session.restoredAt && (
          <p class="muted status-pill">Restored after reload — timer paused</p>
        )}
      </div>
      <div class="run-controls">
        {pauseIsPrimary && pauseButton}
        {canNext && (
          <button class={`btn btn-primary${big}`} onClick={() => fire('next')} disabled={!running}>
            {nextLabel}
          </button>
        )}
        {canRoundDone && (
          <button
            class={`btn btn-primary${big}`}
            onClick={() => fire('roundDone')}
            disabled={!running}
          >
            +1 Round
          </button>
        )}
        {canFail && (
          <button class={`btn btn-danger${big}`} onClick={() => fire('fail')} disabled={!running}>
            Fail
          </button>
        )}
        <div class="run-controls-secondary">
          {!pauseIsPrimary && pauseButton}
          {openSets && (
            <button class="btn" onClick={() => fire('endBlock')}>
              End Block
            </button>
          )}
          {canSkipBlock && (
            <button class="btn" onClick={() => fire('fail')} disabled={!running}>
              Skip Block
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
