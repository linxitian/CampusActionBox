"""Narrow semantic DTOs. Models cannot supply database identifiers, SQL, statuses or operation lists."""

from __future__ import annotations

from datetime import date
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, AwareDatetime, model_validator

from ..dto import Interval

Short = Annotated[str, Field(min_length=1, max_length=256)]
Minutes = Annotated[int, Field(ge=1, le=525600)]
Weekday = Annotated[int, Field(ge=1, le=7)]
Week = Annotated[int, Field(ge=1, le=53)]
Index = Annotated[int, Field(ge=1, le=99)]


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Three(Strict):
    o: Minutes
    m: Minutes
    p: Minutes

    @model_validator(mode="after")
    def ordered(self):
        if not self.o <= self.m <= self.p:
            raise ValueError("ordered")
        return self


class Part(Strict):
    title: Short
    description: str = ""
    estimate: Three
    minutes: Minutes | None = None
    after: list[Index] = Field(default_factory=list, max_length=32)
    splittable: bool = True
    deadlineAt: AwareDatetime | None = None
    earliestStartAt: AwareDatetime | None = None
    executionWindows: list[Interval] = Field(default_factory=list, max_length=30)


class Parts(Strict):
    steps: list[Part] = Field(max_length=30)


class Common(Strict):
    localDate: date | None = None
    startClock: Annotated[str, Field(pattern=r"^(?:[01]?\d|2[0-3]):[0-5]\d$")] | None = None
    endClock: Annotated[str, Field(pattern=r"^(?:(?:[01]?\d|2[0-3]):[0-5]\d|24:00)$")] | None = None
    title: Short | None = None
    description: str | None = Field(default=None, max_length=4000)
    location: str | None = None
    teacher: str | None = None
    weekday: Weekday | None = None
    startPeriod: Index | None = None
    endPeriod: Index | None = None
    weeks: list[Week] | None = None
    parity: Literal["odd", "even", "all"] | None = None
    startAt: AwareDatetime | None = None
    endAt: AwareDatetime | None = None
    deadlineAt: AwareDatetime | None = None
    earliestStartAt: AwareDatetime | None = None
    executionWindows: list[Interval] | None = None
    minutes: Minutes | None = None
    importance: Annotated[int, Field(ge=0, le=100)] | None = None
    reminderMinutes: Annotated[int, Field(ge=-1, le=43200)] | None = None
    maxSession: Annotated[int, Field(ge=1, le=1440)] | None = None
    splittable: bool | None = None


class Finding(Common):
    autoPlan: bool | None = None
    title: Short
    kind: Literal["COURSE", "FIXED", "FLEXIBLE", "PROJECT"]
    intent: Literal["NEW", "UPDATE", "CANCEL", "MOVE_CLASS", "CANCEL_CLASS"] = "NEW"
    evidence: str = Field(max_length=1800)
    originalTitle: str | None = None
    relatedCourse: str | None = None
    originalLocalDate: date | None = None
    publishedAt: AwareDatetime | None = None
    estimate: Three | None = None
    steps: list[Part] = Field(default_factory=list, max_length=30)
    questions: list[Short] = Field(default_factory=list, max_length=10)


class PeriodInput(Strict):
    periodNo: Index
    start: Annotated[str, Field(pattern=r"^(?:[01]?\d|2[0-3]):[0-5]\d$")]
    end: Annotated[str, Field(pattern=r"^(?:(?:[01]?\d|2[0-3]):[0-5]\d|24:00)$")]


class PeriodPattern(Strict):
    first: Index
    last: Index
    start: Annotated[str, Field(pattern=r"^(?:[01]?\d|2[0-3]):[0-5]\d$")]
    length: int = Field(ge=1, le=480)
    gap: int = Field(ge=0, le=240)


class CalendarPatch(Strict):
    patterns: list[PeriodPattern] = Field(default_factory=list, max_length=10)
    name: Short | None = None
    week1Monday: date | None = None
    currentWeek: Week | None = None
    weekCount: Week | None = None
    periods: list[PeriodInput] = Field(default_factory=list, max_length=99)


class Findings(Strict):
    calendar: CalendarPatch | None = None
    items: list[Finding] = Field(max_length=80)
    ignored: list[Short] = Field(default_factory=list, max_length=12)


class RulePatch(Strict):
    days: list[Weekday] = Field(default_factory=list)
    localDate: date | None = None
    start: int = Field(ge=0, lt=1440)
    end: int = Field(gt=0, le=1440)
    kind: Literal["AVAILABLE", "PROTECTED", "PREFERRED"]
    reason: str = ""
    operation: Literal["ADD", "REPLACE", "REMOVE"] = "ADD"


class PreferencePatch(Strict):
    reply: str | None = Field(default=None, max_length=700)
    rules: list[RulePatch] = Field(default_factory=list, max_length=40)
    maxDailyTaskMinutes: Annotated[int, Field(ge=1, le=1440)] | None = None
    breakMinutes: Annotated[int, Field(ge=0, le=1440)] | None = None
    minSessionMinutes: Annotated[int, Field(ge=1, le=1440)] | None = None
    preferredSessionMinutes: Annotated[int, Field(ge=1, le=1440)] | None = None
    maxSessionMinutes: Annotated[int, Field(ge=1, le=1440)] | None = None
    bufferMinutes: Annotated[int, Field(ge=0, le=180)] | None = None
    preserveExistingPlans: bool | None = None
    defaultSplittable: bool | None = None
    questions: list[Short] = Field(default_factory=list, max_length=10)


class Edit(Common):
    evidence: str | None = Field(default=None, max_length=1000)
    autoPlan: bool | None = None
    relatedCourse: Short | None = None
    after: list[Index] | None = Field(default=None, max_length=30)
    clear: list[
        Literal[
            "location",
            "teacher",
            "description",
            "deadlineAt",
            "earliestStartAt",
            "executionWindows",
            "reminderMinutes",
            "relatedCourse",
        ]
    ] = Field(default_factory=list)
    confirmDuplicate: bool = False
    index: Index
    step: Index | None = None
    slot: Index | None = None
    remove: bool = False
    replaceSteps: list[Part] | None = Field(default=None, max_length=30)
    originalLocalDate: date | None = None
    action: Literal["MOVE", "CANCEL"] | None = None


class CourseBatch(Strict):
    weeks: list[Week] | None = None
    parity: Literal["odd", "even", "all"] | None = None
    teacher: Short | None = None
    location: Short | None = None
    reminderMinutes: Annotated[int, Field(ge=-1, le=43200)] | None = None
    onlyMissing: bool = False


class BatchFields(Strict):
    scope: Literal["ALL", "TASKS", "EVENTS"] = "ALL"
    onlyMissing: bool = True
    minutes: Minutes | None = None
    localDate: date | None = None
    endClock: Annotated[str, Field(pattern=r"^(?:(?:[01]?\d|2[0-3]):[0-5]\d|24:00)$")] | None = None
    location: Short | None = None
    reminderMinutes: Annotated[int, Field(ge=-1, le=43200)] | None = None
    deadlineAt: AwareDatetime | None = None
    autoPlan: bool | None = None


class StepPiece(Strict):
    title: Short
    description: str | None = Field(default=None, max_length=2000)
    minutes: Minutes | None = None
    estimate: Three | None = None


class StepEdit(Strict):
    index: Index
    action: Literal["ADD", "UPDATE", "REMOVE", "MOVE", "SPLIT", "MERGE", "DEPEND"]
    step: Index | None = None
    through: Index | None = None
    position: Index | None = None
    title: Short | None = None
    description: str | None = Field(default=None, max_length=2000)
    minutes: Minutes | None = None
    estimate: Three | None = None
    pieces: list[StepPiece] = Field(default_factory=list, max_length=20)
    after: list[Index] | None = Field(default=None, max_length=30)
    deadlineAt: AwareDatetime | None = None
    earliestStartAt: AwareDatetime | None = None
    executionWindows: list[Interval] | None = None
    maxSession: Annotated[int, Field(ge=1, le=1440)] | None = None
    splittable: bool | None = None


class Refinement(Strict):
    reply: str | None = Field(default=None, max_length=700)
    stepEdits: list[StepEdit] = Field(default_factory=list, max_length=50)
    batch: BatchFields | None = None
    allCourses: CourseBatch | None = None
    calendar: CalendarPatch | None = None
    additions: list[Finding] = Field(default_factory=list, max_length=20)
    publishedAt: AwareDatetime | None = None
    edits: list[Edit] = Field(default_factory=list, max_length=80)
    temporary: PreferencePatch | None = None
    questions: list[Short] = Field(default_factory=list, max_length=10)
