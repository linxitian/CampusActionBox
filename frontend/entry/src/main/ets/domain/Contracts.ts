// Generated from contracts/openapi.json by tools/sync_contracts.py

export interface Interval {
  startAt: string
  endAt: string
}

export interface SessionPolicy {
  splittable: boolean
  minMinutes: number
  preferredMinutes: number
  maxMinutes: number
}

export interface Item {
  id: string
  kind: string
  title: string
  description: string
  location: string | null
  relatedCourseId: string | null
  status: string
  deadlineAt: string | null
  estimatedMinutes: number | null
  remainingMinutes: number | null
  priority: number
  prioritySource: string
  sessionPolicy: SessionPolicy
  revision: number
  earliestStartAt?: string | null
  executionWindows?: Array<Interval>
  reminderMinutes?: number | null
  importance?: number
  pendingCourses?: Array<PendingCourse>
  pendingTime?: PendingTime | null
}

export interface Step {
  id: string
  itemId: string
  title: string
  description: string
  estimatedMinutes: number
  remainingMinutes: number
  status: string
  deadlineAt: string | null
  sessionPolicy: SessionPolicy
  revision: number
  earliestStartAt?: string | null
  executionWindows?: Array<Interval>
}

export interface Dependency {
  predecessorId: string
  successorId: string
}

export interface Block {
  id: string
  itemId: string
  stepId: string | null
  startAt: string
  endAt: string
  mobility: string
  source: string
  status: string
  revision: number
}

export interface CourseRule {
  id: string
  itemId: string
  semesterId: string
  weekday: number
  startPeriod: number
  endPeriod: number
  weeks: Array<number>
  teacher: string | null
  location: string | null
  revision: number
}

export interface CourseException {
  id: string
  ruleId: string
  originalLocalDate: string
  action: string
  startAt: string | null
  endAt: string | null
  location: string | null
  revision: number
}

export interface Period {
  periodNo: number
  startMinute: number
  endMinute: number
}

export interface Semester {
  id: string
  name: string
  week1Monday: string
  timezone: string
  weekCount: number
  periods: Array<Period>
}

export interface AvailabilityRule {
  weekday: number | null
  localDate: string | null
  startMinute: number
  endMinute: number
  kind: string
  weight: number
  reason: string
}

export interface Preferences {
  timezone: string
  rules: Array<AvailabilityRule>
  maxDailyTaskMinutes: number
  breakMinutes: number
  minSessionMinutes: number
  preferredSessionMinutes: number
  preserveExistingPlans: boolean
  bufferMinutes?: number
  maxSessionMinutes?: number
  defaultSplittable?: boolean
}

export interface Snapshot {
  revision: number
  now: string
  horizonEnd: string
  preferences: Preferences
  items: Array<Item>
  steps: Array<Step>
  dependencies: Array<Dependency>
  blocks: Array<Block>
  semesters: Array<Semester>
  courseRules: Array<CourseRule>
  courseExceptions: Array<CourseException>
  pendingCalendars?: Array<CalendarHint>
  dailyUsage?: Array<DailyUsage>
}

export interface Ambiguity {
  targetId: string | null
  field: string
  message: string
  blocking: boolean
  proposedValue?: string
  courseChange?: CourseChangeHint
}

export interface Unscheduled {
  itemId: string
  stepId: string | null
  remainingMinutes: number
  reason: string
}

export interface CreateBlock {
  op: string
  block: Block
}

export interface MoveBlock {
  op: string
  blockId: string
  expectedRevision: number
  startAt: string
  endAt: string
}

export interface RemoveBlock {
  op: string
  blockId: string
  expectedRevision: number
}

export type ScheduleOperation = CreateBlock | MoveBlock | RemoveBlock

export interface PlanRequest {
  requestId: string
  baseRevision: number
  reason: string
  snapshot: Snapshot
  affectedItemIds: Array<string>
}

export interface PlanResult {
  requestId: string
  baseRevision: number
  solverStatus: string
  operations: Array<ScheduleOperation>
  unscheduled: Array<Unscheduled>
  explanation: string
  warnings: Array<string>
  horizonDays?: number
  replanMode?: string
}

export interface UpsertItem {
  op: string
  value: Item
  expectedRevision: number | null
}

export interface UpsertStep {
  op: string
  value: Step
  expectedRevision: number | null
}

export interface UpsertBlock {
  op: string
  value: Block
  expectedRevision: number | null
}

export interface UpsertCourseRule {
  op: string
  value: CourseRule
  expectedRevision: number | null
}

export interface UpsertCourseException {
  op: string
  value: CourseException
  expectedRevision: number | null
}

export interface DeleteDraftObject {
  op: string
  targetType: string
  targetId: string
  expectedRevision: number
}

export type DraftOperation = UpsertItem | UpsertStep | UpsertBlock | UpsertCourseRule | UpsertCourseException | DeleteDraftObject

export interface Draft {
  id: string
  baseRevision: number
  draftRevision: number
  operations: Array<DraftOperation>
  dependencies: Array<Dependency>
  dependencyReplaceItemIds: Array<string>
  ambiguities: Array<Ambiguity>
  plan: PlanResult | null
  summary: string
  calendar?: CalendarHint
  inferredWeekCount?: boolean
  planDeferred?: boolean
  conversation?: Array<ChatTurn>
  wholePlan?: boolean
  planItemId?: string
  replyOnly?: boolean
  temporaryPreferences?: Preferences | null
  notices?: Array<string>
  autoEstimateItemIds?: Array<string>
}

export interface TextInput {
  requestId: string
  text: string
  referenceAt: string | null
  snapshot: Snapshot
}

export interface ImportMultipart {
  requestId: string
  text?: string
  referenceAt?: string
  snapshot: string
  images: Array<string>
}

export interface RefineRequest {
  requestId: string
  draft: Draft
  instruction: string
  snapshot: Snapshot
}

export interface BreakdownRequest {
  requestId: string
  item: Item
  preferences: Preferences
}

export interface BreakdownResult {
  steps: Array<Step>
  dependencies: Array<Dependency>
  warnings: Array<string>
}

export interface EstimateRequest {
  requestId: string
  title: string
  description: string
  userEstimateMinutes: number | null
  historicalRatios: Array<number>
}

export interface EstimateResult {
  optimisticMinutes: number
  likelyMinutes: number
  pessimisticMinutes: number
  estimatedMinutes: number
  method: string
  warnings: Array<string>
}

export interface PreferenceRequest {
  requestId: string
  text: string
  current: Preferences
  conversation?: Array<ChatTurn>
  referenceAt?: string
}

export interface PreferenceResult {
  proposed: Preferences
  ambiguities: Array<Ambiguity>
  conversation?: Array<ChatTurn>
}

export interface ValidateRequest {
  snapshot: Snapshot
  result: PlanResult
  affectedItemIds?: Array<string>
}

export interface ValidationResult {
  valid: boolean
  errors: Array<string>
}

export interface Error {
  requestId: string
  code: string
  message: string
  retryable: boolean
  details: Array<string>
}

export interface Health {
  status: string
}

export interface Capabilities {
  contractVersion: string
  vision: boolean
  text: boolean
  solver: boolean
  maxImages: number
  maxImageBytes: number
  maxHorizonDays: number
}

export interface PendingCourse {
  id: string
  semesterId: string | null
  weekday: number | null
  startPeriod: number | null
  endPeriod: number | null
  weeks: Array<number>
  parity: string | null
  teacher: string | null
  location: string | null
}

export interface PendingTime {
  localDate: string | null
  startMinute: number | null
  endMinute: number | null
  minutes: number | null
  relativeDay: string | null
}

export interface CalendarHint {
  id: string
  name: string
  week1Monday: string | null
  timezone: string
  weekCount: number | null
  periods: Array<Period>
}

export interface ChatTurn {
  user: string
  assistant: string
}

export interface DailyUsage {
  localDate: string
  minutes: number
}

export interface CourseChangeHint {
  action: string
  originalLocalDate: string | null
  startAt: string | null
  endAt: string | null
  location: string | null
}
