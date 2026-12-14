"""Generated from contracts/openapi.json by tools/sync_contracts.py."""
from __future__ import annotations
from datetime import date
from typing import Annotated, Literal
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

class Wire(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)

class Interval(Wire):
    startAt: AwareDatetime
    endAt: AwareDatetime

class SessionPolicy(Wire):
    splittable: bool
    minMinutes: Annotated[int, Field(ge=1)]
    preferredMinutes: Annotated[int, Field(ge=1)]
    maxMinutes: Annotated[int, Field(ge=1)]

class Item(Wire):
    id: Annotated[str, Field(min_length=1, max_length=128)]
    kind: Literal['COURSE', 'FIXED', 'FLEXIBLE', 'PROJECT']
    title: Annotated[str, Field(min_length=1)]
    description: str
    location: str | None
    relatedCourseId: Annotated[str, Field(min_length=1, max_length=128)] | None
    status: Literal['PENDING', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'ARCHIVED']
    deadlineAt: AwareDatetime | None
    estimatedMinutes: Annotated[int, Field(ge=0)] | None
    remainingMinutes: Annotated[int, Field(ge=0)] | None
    priority: Annotated[int, Field(ge=0, le=100)]
    prioritySource: Literal['AUTO', 'USER']
    sessionPolicy: SessionPolicy
    revision: Annotated[int, Field(ge=0)]
    earliestStartAt: AwareDatetime | None = None
    executionWindows: list[Interval] | None = None
    reminderMinutes: Annotated[int, Field(ge=-1, le=43200)] | None = None
    importance: Annotated[int, Field(ge=0, le=100)] | None = None
    pendingCourses: list[PendingCourse] | None = None
    pendingTime: PendingTime | None = None

class Step(Wire):
    id: Annotated[str, Field(min_length=1, max_length=128)]
    itemId: Annotated[str, Field(min_length=1, max_length=128)]
    title: Annotated[str, Field(min_length=1)]
    description: str
    estimatedMinutes: Annotated[int, Field(ge=1)]
    remainingMinutes: Annotated[int, Field(ge=0)]
    status: Literal['PENDING', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED']
    deadlineAt: AwareDatetime | None
    sessionPolicy: SessionPolicy
    revision: Annotated[int, Field(ge=0)]
    earliestStartAt: AwareDatetime | None = None
    executionWindows: list[Interval] | None = None

class Dependency(Wire):
    predecessorId: Annotated[str, Field(min_length=1, max_length=128)]
    successorId: Annotated[str, Field(min_length=1, max_length=128)]

class Block(Wire):
    id: Annotated[str, Field(min_length=1, max_length=128)]
    itemId: Annotated[str, Field(min_length=1, max_length=128)]
    stepId: Annotated[str, Field(min_length=1, max_length=128)] | None
    startAt: AwareDatetime
    endAt: AwareDatetime
    mobility: Literal['IMMUTABLE', 'MOVABLE', 'LOCKED']
    source: Literal['AI', 'USER', 'COURSE']
    status: Literal['ACTIVE', 'INVALIDATED', 'COMPLETED', 'CANCELLED', 'BLOCKED']
    revision: Annotated[int, Field(ge=0)]

class CourseRule(Wire):
    id: Annotated[str, Field(min_length=1, max_length=128)]
    itemId: Annotated[str, Field(min_length=1, max_length=128)]
    semesterId: Annotated[str, Field(min_length=1, max_length=128)]
    weekday: Annotated[int, Field(ge=1, le=7)]
    startPeriod: Annotated[int, Field(ge=1)]
    endPeriod: Annotated[int, Field(ge=1)]
    weeks: list[Annotated[int, Field(ge=1, le=53)]]
    teacher: str | None
    location: str | None
    revision: Annotated[int, Field(ge=0)]

class CourseException(Wire):
    id: Annotated[str, Field(min_length=1, max_length=128)]
    ruleId: Annotated[str, Field(min_length=1, max_length=128)]
    originalLocalDate: date
    action: Literal['CANCEL', 'MOVE']
    startAt: AwareDatetime | None
    endAt: AwareDatetime | None
    location: str | None
    revision: Annotated[int, Field(ge=0)]

class Period(Wire):
    periodNo: Annotated[int, Field(ge=1)]
    startMinute: Annotated[int, Field(ge=0, le=1440)]
    endMinute: Annotated[int, Field(ge=0, le=1440)]

class Semester(Wire):
    id: Annotated[str, Field(min_length=1, max_length=128)]
    name: Annotated[str, Field(min_length=1)]
    week1Monday: date
    timezone: Annotated[str, Field(min_length=1)]
    weekCount: Annotated[int, Field(ge=1, le=53)]
    periods: list[Period]

class AvailabilityRule(Wire):
    weekday: Annotated[int, Field(ge=1, le=7)] | None
    localDate: date | None
    startMinute: Annotated[int, Field(ge=0, le=1440)]
    endMinute: Annotated[int, Field(ge=0, le=1440)]
    kind: Literal['AVAILABLE', 'PROTECTED', 'PREFERRED']
    weight: Annotated[int, Field(ge=0, le=100)]
    reason: str

class Preferences(Wire):
    timezone: Annotated[str, Field(min_length=1)]
    rules: list[AvailabilityRule]
    maxDailyTaskMinutes: Annotated[int, Field(ge=1)]
    breakMinutes: Annotated[int, Field(ge=0)]
    minSessionMinutes: Annotated[int, Field(ge=1)]
    preferredSessionMinutes: Annotated[int, Field(ge=1)]
    preserveExistingPlans: bool
    bufferMinutes: Annotated[int, Field(ge=0, le=180)] | None = None
    maxSessionMinutes: Annotated[int, Field(ge=1, le=1440)] | None = None
    defaultSplittable: bool | None = None

class Snapshot(Wire):
    revision: Annotated[int, Field(ge=0)]
    now: AwareDatetime
    horizonEnd: AwareDatetime
    preferences: Preferences
    items: list[Item]
    steps: list[Step]
    dependencies: list[Dependency]
    blocks: list[Block]
    semesters: list[Semester]
    courseRules: list[CourseRule]
    courseExceptions: list[CourseException]
    pendingCalendars: list[CalendarHint] | None = None
    dailyUsage: list[DailyUsage] | None = None

class Ambiguity(Wire):
    targetId: Annotated[str, Field(min_length=1, max_length=128)] | None
    field: Annotated[str, Field(min_length=1)]
    message: Annotated[str, Field(min_length=1)]
    blocking: bool
    proposedValue: str | None = None
    courseChange: CourseChangeHint | None = None

class Unscheduled(Wire):
    itemId: Annotated[str, Field(min_length=1, max_length=128)]
    stepId: Annotated[str, Field(min_length=1, max_length=128)] | None
    remainingMinutes: Annotated[int, Field(ge=0)]
    reason: Literal['NO_WINDOW', 'DEADLINE_PASSED', 'DEPENDENCY', 'DAILY_LIMIT', 'LOCK_CONFLICT', 'OUTSIDE_HORIZON', 'SOLVER_LIMIT', 'MISSING_DATA']

class CreateBlock(Wire):
    op: Literal['CREATE_BLOCK']
    block: Block

class MoveBlock(Wire):
    op: Literal['MOVE_BLOCK']
    blockId: Annotated[str, Field(min_length=1, max_length=128)]
    expectedRevision: Annotated[int, Field(ge=0)]
    startAt: AwareDatetime
    endAt: AwareDatetime

class RemoveBlock(Wire):
    op: Literal['REMOVE_BLOCK']
    blockId: Annotated[str, Field(min_length=1, max_length=128)]
    expectedRevision: Annotated[int, Field(ge=0)]

ScheduleOperation = CreateBlock | MoveBlock | RemoveBlock

class PlanRequest(Wire):
    requestId: Annotated[str, Field(min_length=1, max_length=128)]
    baseRevision: Annotated[int, Field(ge=0)]
    reason: Literal['INITIAL', 'TASK_COMPLETED', 'TASK_REOPENED', 'STEP_COMPLETED', 'ITEM_CHANGED', 'COURSE_CHANGED', 'FIXED_CHANGED', 'PREFERENCE_CHANGED', 'EXPIRED', 'APP_RESUMED', 'MANUAL']
    snapshot: Snapshot
    affectedItemIds: list[Annotated[str, Field(min_length=1, max_length=128)]]

class PlanResult(Wire):
    requestId: Annotated[str, Field(min_length=1, max_length=128)]
    baseRevision: Annotated[int, Field(ge=0)]
    solverStatus: Literal['OPTIMAL', 'FEASIBLE', 'FALLBACK', 'UNKNOWN', 'INFEASIBLE']
    operations: list[ScheduleOperation]
    unscheduled: list[Unscheduled]
    explanation: str
    warnings: list[str]
    horizonDays: Annotated[int, Field(ge=1, le=30)] | None = None
    replanMode: Literal['ASSISTED', 'RULES', 'DEVICE'] | None = None

class UpsertItem(Wire):
    op: Literal['UPSERT_ITEM']
    value: Item
    expectedRevision: Annotated[int, Field(ge=0)] | None

class UpsertStep(Wire):
    op: Literal['UPSERT_STEP']
    value: Step
    expectedRevision: Annotated[int, Field(ge=0)] | None

class UpsertBlock(Wire):
    op: Literal['UPSERT_BLOCK']
    value: Block
    expectedRevision: Annotated[int, Field(ge=0)] | None

class UpsertCourseRule(Wire):
    op: Literal['UPSERT_COURSE_RULE']
    value: CourseRule
    expectedRevision: Annotated[int, Field(ge=0)] | None

class UpsertCourseException(Wire):
    op: Literal['UPSERT_COURSE_EXCEPTION']
    value: CourseException
    expectedRevision: Annotated[int, Field(ge=0)] | None

class DeleteDraftObject(Wire):
    op: Literal['DELETE_OBJECT']
    targetType: Literal['ITEM', 'STEP', 'BLOCK', 'COURSE_RULE', 'COURSE_EXCEPTION']
    targetId: Annotated[str, Field(min_length=1, max_length=128)]
    expectedRevision: Annotated[int, Field(ge=0)]

DraftOperation = UpsertItem | UpsertStep | UpsertBlock | UpsertCourseRule | UpsertCourseException | DeleteDraftObject

class Draft(Wire):
    id: Annotated[str, Field(min_length=1, max_length=128)]
    baseRevision: Annotated[int, Field(ge=0)]
    draftRevision: Annotated[int, Field(ge=1)]
    operations: list[DraftOperation]
    dependencies: list[Dependency]
    dependencyReplaceItemIds: list[Annotated[str, Field(min_length=1, max_length=128)]]
    ambiguities: list[Ambiguity]
    plan: PlanResult | None
    summary: str
    calendar: CalendarHint | None = None
    inferredWeekCount: bool | None = None
    planDeferred: bool | None = None
    conversation: list[ChatTurn] | None = None
    wholePlan: bool | None = None
    planItemId: Annotated[str, Field(min_length=1, max_length=128)] | None = None
    replyOnly: bool | None = None
    temporaryPreferences: Preferences | None = None
    notices: list[str] | None = None
    autoEstimateItemIds: list[Annotated[str, Field(min_length=1, max_length=128)]] | None = None

class TextInput(Wire):
    requestId: Annotated[str, Field(min_length=1, max_length=128)]
    text: Annotated[str, Field(min_length=1)]
    referenceAt: AwareDatetime | None
    snapshot: Snapshot

class ImportMultipart(Wire):
    requestId: Annotated[str, Field(min_length=1, max_length=128)]
    text: str | None = None
    referenceAt: str | None = None
    snapshot: str
    images: list[str]

class RefineRequest(Wire):
    requestId: Annotated[str, Field(min_length=1, max_length=128)]
    draft: Draft
    instruction: Annotated[str, Field(min_length=1)]
    snapshot: Snapshot

class BreakdownRequest(Wire):
    requestId: Annotated[str, Field(min_length=1, max_length=128)]
    item: Item
    preferences: Preferences

class BreakdownResult(Wire):
    steps: list[Step]
    dependencies: list[Dependency]
    warnings: list[str]

class EstimateRequest(Wire):
    requestId: Annotated[str, Field(min_length=1, max_length=128)]
    title: Annotated[str, Field(min_length=1)]
    description: str
    userEstimateMinutes: Annotated[int, Field(ge=1)] | None
    historicalRatios: list[Annotated[float, Field(gt=0)]]

class EstimateResult(Wire):
    optimisticMinutes: Annotated[int, Field(ge=1)]
    likelyMinutes: Annotated[int, Field(ge=1)]
    pessimisticMinutes: Annotated[int, Field(ge=1)]
    estimatedMinutes: Annotated[int, Field(ge=1)]
    method: Literal['PERT', 'USER', 'PERT_CALIBRATED']
    warnings: list[str]

class PreferenceRequest(Wire):
    requestId: Annotated[str, Field(min_length=1, max_length=128)]
    text: Annotated[str, Field(min_length=1)]
    current: Preferences
    conversation: list[ChatTurn] | None = None
    referenceAt: AwareDatetime | None = None

class PreferenceResult(Wire):
    proposed: Preferences
    ambiguities: list[Ambiguity]
    conversation: list[ChatTurn] | None = None

class ValidateRequest(Wire):
    snapshot: Snapshot
    result: PlanResult
    affectedItemIds: list[Annotated[str, Field(min_length=1, max_length=128)]] | None = None

class ValidationResult(Wire):
    valid: bool
    errors: list[str]

class Error(Wire):
    requestId: Annotated[str, Field(min_length=1, max_length=128)]
    code: Annotated[str, Field(min_length=1)]
    message: Annotated[str, Field(min_length=1)]
    retryable: bool
    details: list[str]

class Health(Wire):
    status: Literal['ok']

class Capabilities(Wire):
    contractVersion: Annotated[str, Field(min_length=1)]
    vision: bool
    text: bool
    solver: bool
    maxImages: Annotated[int, Field(ge=1)]
    maxImageBytes: Annotated[int, Field(ge=1)]
    maxHorizonDays: Annotated[int, Field(ge=1)]

class PendingCourse(Wire):
    id: Annotated[str, Field(min_length=1, max_length=128)]
    semesterId: Annotated[str, Field(min_length=1, max_length=128)] | None
    weekday: Annotated[int, Field(ge=1, le=7)] | None
    startPeriod: Annotated[int, Field(ge=1, le=99)] | None
    endPeriod: Annotated[int, Field(ge=1, le=99)] | None
    weeks: list[Annotated[int, Field(ge=1, le=53)]]
    parity: Literal['odd', 'even', 'all'] | None
    teacher: str | None
    location: str | None

class PendingTime(Wire):
    localDate: date | None
    startMinute: Annotated[int, Field(ge=0, le=1439)] | None
    endMinute: Annotated[int, Field(ge=0, le=1440)] | None
    minutes: Annotated[int, Field(ge=1, le=1440)] | None
    relativeDay: Annotated[str, Field(max_length=32)] | None

class CalendarHint(Wire):
    id: Annotated[str, Field(min_length=1, max_length=128)]
    name: Annotated[str, Field(min_length=1)]
    week1Monday: date | None
    timezone: Annotated[str, Field(min_length=1)]
    weekCount: Annotated[int, Field(ge=1, le=53)] | None
    periods: list[Period]

class ChatTurn(Wire):
    user: Annotated[str, Field(min_length=1, max_length=2000)]
    assistant: Annotated[str, Field(min_length=1, max_length=1200)]

class DailyUsage(Wire):
    localDate: date
    minutes: Annotated[int, Field(ge=0, le=1440)]

class CourseChangeHint(Wire):
    action: Literal['MOVE', 'CANCEL']
    originalLocalDate: date | None
    startAt: AwareDatetime | None
    endAt: AwareDatetime | None
    location: str | None

for dto in Wire.__subclasses__():
    dto.model_rebuild()
