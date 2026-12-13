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


class Findings(Strict):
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
    index: Index
    step: Index | None = None
    slot: Index | None = None
    remove: bool = False
    replaceSteps: list[Part] | None = Field(default=None, max_length=30)
    originalLocalDate: date | None = None
    action: Literal["MOVE", "CANCEL"] | None = None


class Refinement(Strict):
    edits: list[Edit] = Field(default_factory=list, max_length=80)
    temporary: PreferencePatch | None = None
    questions: list[Short] = Field(default_factory=list, max_length=10)
