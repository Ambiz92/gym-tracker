import { describe, expect, it, vi } from 'vitest'
import type { ExportTables } from '../data/export'
import { buildCsvFiles, buildJsonFile, CSV_COLUMNS } from '../pages/more/exportFiles'
import { buildExerciseView, buildExerciseSummaries, summaryDetail } from '../pages/history/model'
import { progressionChip } from '../pages/session/hints'
import type { Equipment, Exercise, HistorySet, LastSet, PlanExercise, SetLog } from '../types/db'
import { validateExerciseForm, formFromExercise, emptyForm } from './exerciseForm'
import { defaultTarget, targetFormFrom, validateTargetForm, type PlanTarget } from './planForm'
import { prefillSets } from './prefill'
import { suggestNextWeight } from './progression'
import { DRAFT_STORAGE_KEY, addSet, loadDraft, newDraft, type StorageLike } from './sessionDraft'
import { buildSummary, lastTimeHint, loadLabel, startingValues } from './sessionProgress'
import { SessionStore, type SessionApi, type StoreEnv } from './sessionStore'
import { flowReducer, initialFlow } from './setFlow'

/**
 * End-to-end guard of the weight convention (see barbellLoad.ts): the real pure modules, no mocked
 * conversion, through form -> store -> prefill -> progression -> summary -> history -> export.
 * Barbell: the database holds the TOTAL of both sides; dumbbell: the number as typed.
 */
interface Case {
  equipment: Equipment
  /** Stored kg per kg typed in the logger and the forms. */
  factor: number
  /** Stored weight of the last workout, and what the logger shows for it. */
  lastStored: number
  lastShown: number
  /** What the progression rule suggests after clean workouts at `lastStored`: stored, shown, spoken. */
  nextStored: number
  nextShown: number
  reasonStep: string
  hintSuggested: string
  /** Percent change from `lastStored` to the stored weight after one +2.5 step, as history shows it. */
  pctUp: string
  /** Suffix of a stored weight in history and exports. */
  suffix: string
}

const CASES: readonly Case[] = [
  {
    equipment: 'barbell',
    factor: 2,
    lastStored: 40,
    lastShown: 20,
    nextStored: 45,
    nextShown: 22.5,
    reasonStep: '+2,5 kg per lato',
    hintSuggested: 'suggerito 22,5 kg per lato ↑',
    pctUp: '12.5',
    suffix: ' totali',
  },
  {
    equipment: 'dumbbell',
    factor: 1,
    lastStored: 20,
    lastShown: 20,
    nextStored: 22,
    nextShown: 22,
    reasonStep: '+2 kg',
    hintSuggested: 'suggerito 22 ↑',
    pctUp: '12.5',
    suffix: '',
  },
]

const TARGET = { target_sets: 3, target_reps: 8 } as const

const lastSet = (setNumber: number, weightKg: number, equipment: Equipment): LastSet => ({
  set_number: setNumber,
  reps: 8,
  weight_kg: weightKg,
  equipment_used: equipment,
})

const workoutAt = (weightKg: number, equipment: Equipment): LastSet[] => [1, 2, 3].map((n) => lastSet(n, weightKg, equipment))

const planExercise = (target: PlanTarget): PlanExercise => ({
  id: 'pe1',
  owner_id: 'u1',
  session_id: 's1',
  exercise_id: 'e1',
  position: 1,
  ...target,
})

const exerciseRow = (equipment: Equipment, startingWeightKg: number | null): Exercise => ({
  id: 'e1',
  owner_id: 'u1',
  name: 'Rematore',
  equipment,
  muscles: null,
  execution_steps: null,
  notes: null,
  starting_weight_kg: startingWeightKg,
  archived: false,
  catalog_id: null,
})

const setLogRow = (weightKg: number, equipment: Equipment, workoutId = 'w1'): SetLog => ({
  id: `l-${workoutId}`,
  owner_id: 'u1',
  workout_id: workoutId,
  exercise_id: 'e1',
  set_number: 1,
  reps: 8,
  weight_kg: weightKg,
  equipment_used: equipment,
  rpe: null,
})

const historySet = (workoutId: string, date: string, weightKg: number, equipment: Equipment): HistorySet => ({
  ...setLogRow(weightKg, equipment, workoutId),
  date,
})

function memoryStorage(): StorageLike {
  const data: Record<string, string> = {}
  return {
    getItem: (key) => data[key] ?? null,
    setItem: (key, value) => {
      data[key] = value
    },
    removeItem: (key) => {
      delete data[key]
    },
  }
}

function fakeEnv(storage: StorageLike = memoryStorage()) {
  const api = {
    createWorkout: vi.fn(() => Promise.resolve({})),
    logSet: vi.fn(() => Promise.resolve({})),
    deleteSet: vi.fn(() => Promise.resolve()),
    saveNotes: vi.fn(() => Promise.resolve()),
    deleteWorkout: vi.fn(() => Promise.resolve()),
    linkSlot: vi.fn(() => Promise.resolve()),
    unlinkSlot: vi.fn(() => Promise.resolve()),
  }
  let counter = 0
  const env: StoreEnv = {
    api: api satisfies SessionApi,
    storage,
    uuid: () => `id-${++counter}`,
    today: () => '2026-11-17',
    now: () => 5000,
    onLinkError: () => undefined,
  }
  return { api, env, storage }
}

const session = { id: 's1', name: 'Upper' }

/** Logs one set the way the app does (the logger's number goes through the store) and returns the stored weight sent. */
async function savedWeight(equipment: Equipment, shownKg: number): Promise<number> {
  const { api, env } = fakeEnv()
  const store = new SessionStore(env)
  store.confirmSet(session, { exerciseId: 'e1', reps: 8, weightKg: shownKg, equipment })
  await store.flush()
  return (api.logSet.mock.calls[0] as unknown as [{ weight_kg: number }])[0].weight_kg
}

describe.each(CASES)('$equipment weight round trip', (c) => {
  it('forms: typed values are stored with the convention and shown back as typed', () => {
    const target = validateTargetForm({ sets: '3', reps: '8', unit: 'reps', weight: '10', weightMax: '' }, c.equipment)
    if (!target.ok) throw new Error('target form rejected')
    expect(target.target.suggested_weight_kg).toBe(10 * c.factor)
    expect(targetFormFrom(target.target, c.equipment).weight).toBe('10')

    const exercise = validateExerciseForm({ ...emptyForm(), name: 'Rematore', equipment: c.equipment, startingWeight: '7,5' })
    if (!exercise.ok) throw new Error('exercise form rejected')
    expect(exercise.exercise.starting_weight_kg).toBe(7.5 * c.factor)
    const row = exerciseRow(c.equipment, exercise.exercise.starting_weight_kg ?? null)
    expect(formFromExercise(row).startingWeight).toBe('7,5')

    // A freshly added exercise takes the stored starting weight, and the plan editor shows it as typed.
    expect(targetFormFrom(defaultTarget(row), c.equipment).weight).toBe('7,5')
  })

  it('prefill: stored last sets open the logger at the shown weight, a step is saved as the stored weight', async () => {
    const exercise = { equipment: c.equipment, starting_weight_kg: null }
    const rows = prefillSets(workoutAt(c.lastStored, c.equipment), { ...TARGET, suggested_weight_kg: null }, exercise)
    const opened = startingValues({ row: rows[0]!, previous: undefined, suggestedKg: null })
    expect(opened.weight).toBe(c.lastShown)

    const stepped = flowReducer(initialFlow(opened), { type: 'step', field: 'weight', delta: 2.5 }).values
    expect(stepped.weight).toBe(c.lastShown + 2.5)
    expect(await savedWeight(c.equipment, stepped.weight)).toBe((c.lastShown + 2.5) * c.factor)
  })

  it('prefill: without history the plan suggestion (stored) opens the logger as typed in the plan', () => {
    const target = validateTargetForm({ sets: '3', reps: '8', unit: 'reps', weight: '10', weightMax: '' }, c.equipment)
    if (!target.ok) throw new Error('target form rejected')
    const [row] = prefillSets([], target.target, { equipment: c.equipment, starting_weight_kg: null })
    expect(startingValues({ row: row!, previous: undefined, suggestedKg: null }).weight).toBe(10)
  })

  it('draft: the per-side value survives a reload and an undo, and is converted only when sent', async () => {
    const storage = memoryStorage()
    const first = fakeEnv(storage)
    first.api.logSet.mockImplementation(() => Promise.reject(new Error('offline')))
    const offlineStore = new SessionStore(first.env)
    const set = offlineStore.confirmSet(session, { exerciseId: 'e1', reps: 8, weightKg: 22.5, equipment: c.equipment })
    await offlineStore.flush()

    expect(loadDraft(storage)?.sets[0]?.weightKg).toBe(22.5)
    expect(storage.getItem(DRAFT_STORAGE_KEY)).toContain('"weightKg":22.5')

    const second = fakeEnv(storage)
    const reloaded = new SessionStore(second.env)
    expect(reloaded.getSnapshot().draft?.sets[0]?.weightKg).toBe(22.5)
    await reloaded.flush()
    expect(second.api.logSet).toHaveBeenCalledWith(expect.objectContaining({ weight_kg: 22.5 * c.factor }))
    expect(reloaded.undoSet(set.id)?.weightKg).toBe(22.5)
  })

  it('progression: clean workouts suggest the stored increment, shown and spoken in the logger convention', () => {
    const recent = [workoutAt(c.lastStored, c.equipment), workoutAt(c.lastStored, c.equipment)]
    const hint = suggestNextWeight(recent, TARGET)
    expect(hint.suggested).toBe(c.nextStored)
    expect(hint.reason).toContain(c.reasonStep)

    const target = planExercise({ ...TARGET, target_unit: 'reps', suggested_weight_kg: null, suggested_weight_max_kg: null })
    expect(progressionChip(recent, target)?.description).toContain(`${String(c.nextShown).replace('.', ',')} kg`)

    const [row] = prefillSets(recent[0]!, { ...TARGET, suggested_weight_kg: null }, { equipment: c.equipment, starting_weight_kg: null })
    expect(startingValues({ row: row!, previous: undefined, suggestedKg: hint.suggested }).weight).toBe(c.nextShown)
    expect(lastTimeHint(recent[0]!, 1, 'reps', hint.suggested)).toContain(c.hintSuggested)
  })

  it('summary and history: today versus last time is a delta of stored weights, shown as totals', async () => {
    const todayShown = c.lastShown + 2.5
    const todayStored = todayShown * c.factor
    const draft = addSet(newDraft({ workoutId: 'w2', date: '2026-11-17', sessionId: 's1', sessionName: 'Upper', startedAt: 0 }), {
      id: 'a',
      exerciseId: 'e1',
      setNumber: 1,
      reps: 8,
      weightKg: todayShown,
      equipment: c.equipment,
    })
    const [row] = buildSummary(draft, [{ exerciseId: 'e1', name: 'Rematore', lastSets: workoutAt(c.lastStored, c.equipment) }])
    expect(row).toMatchObject({ weightKg: todayStored, weightsKg: [todayStored], deltaKg: todayStored - c.lastStored })
    expect(loadLabel(row!.weightsKg, c.equipment)).toBe(`1 × ${String(todayStored).replace('.', ',')} kg${c.suffix}`)

    // What the server then holds is what history shows.
    const saved = await savedWeight(c.equipment, todayShown)
    expect(saved).toBe(todayStored)
    const view = buildExerciseView(exerciseRow(c.equipment, null), [
      historySet('w1', '2026-11-09', c.lastStored, c.equipment),
      historySet('w2', '2026-11-16', saved, c.equipment),
    ], '2026-11-20')
    expect(view.kpis.map((kpi) => kpi.value.replace(',', '.'))).toEqual([String(c.lastStored), String(todayStored), `+${c.pctUp}%`])
  })

  it('history: shows the stored weights and a variation computed on them', () => {
    const exercise = exerciseRow(c.equipment, null)
    const down = buildExerciseView(exercise, [historySet('w1', '2026-11-02', 12.5, c.equipment), historySet('w2', '2026-11-09', 10, c.equipment)], '2026-11-20')
    expect(down.workouts.map((workout) => workout.sets)).toEqual([[`1×8 · 10 kg${c.suffix}`], [`1×8 · 12,5 kg${c.suffix}`]])
    expect(down.kpis.map((kpi) => kpi.value)).toEqual(['12,5', '10', '−20%'])

    const flat = buildExerciseView(exercise, [historySet('w1', '2026-11-02', 40, c.equipment), historySet('w2', '2026-11-09', 40, c.equipment)], '2026-11-20')
    expect(flat.kpis.at(-1)?.value).toBe('=')
  })

  it('mixed units never come out of the app flow: the same per-side loads always land as totals', async () => {
    // The original bug: 30/40/40 totals then 15/20/20 per side gave -50%. Now everything logged is stored the same way.
    const weeks = ['2026-11-02', '2026-11-09', '2026-11-16']
    const sets: HistorySet[] = []
    for (const [index, shown] of [15, 20, 20].entries()) {
      sets.push(historySet(`w${index}`, weeks[index]!, await savedWeight(c.equipment, shown), c.equipment))
    }
    expect(sets.map((set) => set.weight_kg)).toEqual([15 * c.factor, 20 * c.factor, 20 * c.factor])

    const view = buildExerciseView(exerciseRow(c.equipment, null), sets, '2026-11-20')
    expect(view.kpis.at(-1)?.value).toBe('+33,3%')
    expect(view.kpis[1]?.value).toBe(String(20 * c.factor))

    const [summary] = buildExerciseSummaries([exerciseRow(c.equipment, null)], sets.map((set) => ({ ...set })))
    expect(summaryDetail(summary!)).toBe(`ultima ${20 * c.factor} kg${c.suffix}`)
  })

  it('export: rows carry the stored values untouched', async () => {
    const target = validateTargetForm({ sets: '3', reps: '8', unit: 'reps', weight: '10', weightMax: '12,5' }, c.equipment)
    const exercise = validateExerciseForm({ ...emptyForm(), name: 'Rematore', equipment: c.equipment, startingWeight: '7,5' })
    if (!target.ok || !exercise.ok) throw new Error('form rejected')
    const stored = await savedWeight(c.equipment, 22.5)

    const tables: ExportTables = {
      exercise: [exerciseRow(c.equipment, exercise.exercise.starting_weight_kg ?? null)],
      plan: [],
      plan_session: [],
      plan_exercise: [planExercise(target.target)],
      warmup_item: [],
      workout: [],
      set_log: [setLogRow(stored, c.equipment)],
      scheduled_session: [],
    }
    const csv = Object.fromEntries(buildCsvFiles(tables, new Date(2026, 10, 17)).map((file) => [file.name.split('-')[2], file.content]))
    const valueOf = (table: keyof typeof CSV_COLUMNS, column: string): string => {
      const [header, line] = (csv[table] as string).split('\r\n')
      return line!.split(',')[header!.split(',').indexOf(column)]!
    }
    expect(valueOf('exercise', 'starting_weight_kg')).toBe(String(7.5 * c.factor))
    expect(valueOf('plan_exercise', 'suggested_weight_kg')).toBe(String(10 * c.factor))
    expect(valueOf('plan_exercise', 'suggested_weight_max_kg')).toBe(String(12.5 * c.factor))
    expect(valueOf('set_log', 'weight_kg')).toBe(String(22.5 * c.factor))

    const json = JSON.parse(buildJsonFile(tables, new Date(2026, 10, 17)).content) as ExportTables
    expect(json.set_log[0]?.weight_kg).toBe(22.5 * c.factor)
  })
})
