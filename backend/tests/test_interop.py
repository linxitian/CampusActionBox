"""Real bidirectional wire test with the same TS modules packaged inside entry."""

import json
import random
import subprocess

from campus.dto import PlanResult
from campus.scheduler.solver import solve
from campus.scheduler.problem import Problem
from campus.scheduler.validate import validate_result
from conftest import ROOT, fixture
from test_solver import tasks, request


def test_client_and_server_validate_each_other():
    data = [fixture("plan-request")]
    rng = random.Random(20261212)
    for index in range(32):
        case = fixture("plan-request")
        case["requestId"] = str(index)
        snap = tasks(case, [rng.randint(10, 99) for _ in range(1 + index % 4)], index % 3 != 0)
        snap["preferences"].update(
            breakMinutes=rng.randint(0, 15), maxDailyTaskMinutes=rng.randint(25, 320)
        )
        snap["blocks"] = [fixture("plan-request")["snapshot"]["blocks"][0]]
        snap["preferences"]["bufferMinutes"] = rng.randint(0, 20)
        data.append(case)
    inputs = [
        dict(request=case, result=solve(request(case), seconds=0.4).model_dump(mode="json"))
        for case in data
    ]
    process = subprocess.run(
        ["node", "--import", "./tests/native/load.mjs", "tests/native/cross.mjs"],
        text=True,
        input=json.dumps(inputs),
        capture_output=True,
        cwd=ROOT,
        timeout=45,
    )
    assert process.returncode == 0, process.stderr
    output = json.loads(process.stdout)
    assert len(output) == len(inputs)
    for case, result in zip(data, output):
        wire = PlanResult.model_validate_json(json.dumps(result))
        assert wire.solverStatus == "FALLBACK"
        validate_result(Problem(request(case)), wire)
