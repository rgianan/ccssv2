import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { handleRequest } from "../dispatch.mjs";
import { asShownNow } from "../import/verify.mjs";
import { appsScript } from "./apps-script.mjs";
import { ADMIN, buildDataset, loadIntoDb, loadIntoGas } from "./dataset.mjs";
import { SERVICES, addServices, freshDatabase } from "./fixture.mjs";

/**
 * Every admin read, put to Apps Script (the real .gs files) and to the new
 * backend over the same records, must come back the same.
 */

process.env.TZ = "UTC";
process.env.AUDIT_HASH_SECRET = "audit";

let db, gas, token;
before(async () => {
  const data = buildDataset();
  db = await freshDatabase();
  await addServices(db);
  await loadIntoDb(db, data);
  gas = appsScript({ services: SERVICES });
  loadIntoGas(gas, data);
  const login = await handleRequest(
    { action: "adminLogin", email: ADMIN.email, password: ADMIN.password },
    { db, requestContext: { clientIp: "192.0.2.1", requestId: "sin1::reads" } },
  );
  assert.equal(login.ok, true, login.error);
  token = login.data.token;
});

async function both(action, args) {
  const reply = await handleRequest(
    { action, adminToken: token, ...args },
    { db },
  );
  assert.equal(reply.ok, true, reply.error);
  const call = {
    adminGetOverview: `adminGetOverview(__a.period || {}, 't')`,
    adminGetResponses: `adminGetResponses(__a.filters || {}, 't')`,
    adminGetCoaRequests: `adminGetCoaRequests(__a.filters || {}, 't')`,
    adminGetServices: `adminGetServices('t')`,
    adminGetSettings: `adminGetSettings('t')`,
    adminGetServiceStats: `adminGetServiceStats(__a.period || {}, 't')`,
    adminGetReports: `adminGetReports('t')`,
    adminGetUsers: `adminGetUsers('t')`,
    adminGetAuditLog: `adminGetAuditLog(__a.filters || {}, 't')`,
  }[action];
  // The Citizen's Charter flag came after the sheets, so they lack it.
  const actual = Array.isArray(reply.data)
    ? reply.data.map(({ in_charter, ...row }) => row)
    : reply.data;
  const expected = gas.call(call, { __a: args });
  return {
    actual,
    expected:
      action === "adminGetResponses"
        ? asShownNow(expected, actual, SERVICES)
        : expected,
  };
}

const same = async (action, args = {}) => {
  const { actual, expected } = await both(action, args);
  assert.deepEqual(actual, expected);
  return actual;
};

describe("adminGetOverview", () => {
  const periods = [
    { type: "quarter", year: 2026, quarter: 1 },
    { type: "quarter", year: "2026", quarter: "3" },
    { type: "quarter", year: 2026, quarter: 4 },
    { type: "quarter", year: 2025, quarter: 4 },
    { type: "year", year: 2026 },
    { type: "YEAR", year: 2025 },
    { type: "quarter", year: 2027, quarter: 1 },
    { type: "quarter", year: 2026, quarter: 9 },
    { type: "quarter", year: 2026.5, quarter: 2 },
    {},
  ];
  for (const period of periods)
    test(JSON.stringify(period), async () => {
      const overview = await same("adminGetOverview", { period });
      if (JSON.stringify(period) === '{"type":"year","year":2026}')
        assert.ok(
          overview.totalResponses > 30,
          "the dataset exercises the year",
        );
    });
});

describe("adminGetResponses", () => {
  const filters = [
    {},
    { offset: 25 },
    { offset: 50, limit: 25 },
    { offset: 500 },
    { limit: 10 },
    { limit: 9999 },
    { limit: "abc", offset: "x" },
    { query: "gmail" },
    { query: "  CSM-001 " },
    { query: "region 4" },
    { query: "citizen" },
    { query: "queue was" },
    { query: "=sum" },
    { query: "no such text anywhere" },
    { serviceCode: "cem/ced" },
    { serviceCode: "OTHER", query: "walk-in" },
    { coaStatus: "issued" },
    { coaStatus: "NONE" },
    { coaStatus: "ERROR: Drive quota exceeded" },
    { period: { type: "quarter", year: 2026, quarter: 3 } },
    {
      period: { type: "year", year: "2026" },
      serviceCode: "SIAP 1",
      offset: 3,
      limit: 25,
    },
    { period: { type: "quarter", year: "" } },
    {
      period: { type: "quarter", year: 2026, quarter: 4 },
      coaStatus: "REQUESTED",
      query: "@",
    },
  ];
  for (const f of filters)
    test(JSON.stringify(f), () => same("adminGetResponses", { filters: f }));
});

describe("one response, wherever it is shown", () => {
  const ask = async (action, args) => {
    const reply = await handleRequest(
      { action, adminToken: token, ...args },
      { db },
    );
    assert.equal(reply.ok, true, reply.error);
    return reply.data;
  };
  const period = { type: "quarter", year: 2019, quarter: 1 };
  // Two responses alone in their quarter, put back as they were afterwards.
  const alone = async (run) => {
    const rows = await db.query(
      "select * from csm.responses where service_id = 'S-FREE' order by seq limit 2",
    );
    try {
      await db.query(
        `update csm.responses set transaction_date = '2019-02-01', cc1 = '1',
           sqd0='5', sqd1='5', sqd2='5', sqd3='5', sqd4='5', sqd5='1', sqd6='5', sqd7='5', sqd8='5'
         where reference_id = any($1)`,
        [rows.map((r) => r.reference_id)],
      );
      await run(rows.map((r) => r.reference_id));
    } finally {
      for (const r of rows)
        await db.query(
          `update csm.responses set transaction_date = $2, cc1 = $3, sqd0 = $4, sqd1 = $5, sqd2 = $6,
             sqd3 = $7, sqd4 = $8, sqd5 = $9, sqd6 = $10, sqd7 = $11, sqd8 = $12,
             service_code = $13, other_service = $14 where reference_id = $1`,
          [
            r.reference_id,
            r.transaction_date,
            r.cc1,
            ...[0, 1, 2, 3, 4, 5, 6, 7, 8].map((n) => r[`sqd${n}`]),
            r.service_code,
            r.other_service,
          ],
        );
    }
  };

  test("has one score: a free program's fee rating counts in neither", () =>
    alone(async () => {
      const list = await ask("adminGetResponses", { filters: { period } });
      const overview = await ask("adminGetOverview", { period });
      assert.deepEqual(
        list.rows.map((r) => [r.overall, r.sqd5]),
        [
          [5, "N/A"],
          [5, "N/A"],
        ],
      );
      assert.equal(overview.overall, 5);
    }));

  test("is counted under its program's present name after a rename", () =>
    alone(async ([first]) => {
      await db.query(
        "update csm.responses set service_code = 'OLD CODE' where reference_id = $1",
        [first],
      );
      const { services } = await ask("adminGetOverview", { period });
      assert.equal(services.length, 1);
      assert.equal(services[0].respondents, 2);
      assert.equal(
        services[0].code,
        SERVICES.find((s) => s.service_id === "S-FREE").code,
      );
    }));

  test("does not show an Other services description under a main program", () =>
    alone(async ([first]) => {
      await db.query(
        "update csm.responses set other_service = 'Left over' where reference_id = $1",
        [first],
      );
      const { rows } = await ask("adminGetResponses", { filters: { period } });
      assert.deepEqual(
        rows.map((r) => [r.otherService, r.serviceId]),
        [
          ["", "S-FREE"],
          ["", "S-FREE"],
        ],
      );
    }));
});

describe("adminGetCoaRequests", () => {
  for (const status of [
    "",
    "requested",
    "PROCESSING",
    "ISSUED",
    "DECLINED",
    "ERROR",
    "NONE",
  ])
    test(status || "(all)", async () => {
      const list = await same("adminGetCoaRequests", { filters: { status } });
      if (status === "ISSUED")
        assert.ok(
          list.some((c) => c.detailsChanged) &&
            list.some((c) => !c.detailsChanged),
        );
    });
});

describe("programs, settings, statistics, reports and users", () => {
  test("adminGetServices", async () => {
    const { actual, expected } = await both("adminGetServices", {});
    // The sheet's row number, which no screen reads, has no counterpart here.
    assert.deepEqual(
      actual,
      expected.map(({ rowIndex, ...service }) => service),
    );
  });
  test("adminGetSettings", () => same("adminGetSettings"));
  for (const period of [
    { type: "quarter", year: 2026, quarter: 3 },
    { type: "quarter", year: 2026, quarter: 2 },
    { type: "year", year: 2026 },
    { type: "quarter", year: 2030, quarter: 1 },
  ])
    test(`adminGetServiceStats ${JSON.stringify(period)}`, () =>
      same("adminGetServiceStats", { period }));
  test("adminGetReports", () => same("adminGetReports"));
  test("adminGetUsers", () => same("adminGetUsers"));
});

describe("adminGetAuditLog", () => {
  before(async () => {
    // A few more entries to read, then the same log copied into the sheet.
    for (const password of ["wrong password!", ADMIN.password])
      await handleRequest(
        { action: "adminLogin", email: ADMIN.email, password },
        { db, requestContext: { clientIp: "192.0.2.2" } },
      );
    const entries = await db.query(
      `select logged_at as timestamp, audit_id, actor_email, actor_role, action, target_type,
              target_id, outcome, details, request_id, previous_hash, entry_hash
       from csm.audit_log order by seq`,
    );
    const columns = Object.keys(entries[0]);
    gas.setSheet("Audit", [
      columns,
      ...entries.map((e) => columns.map((c) => e[c])),
    ]);
    gas.props.AUDIT_HEAD_HASH = entries.at(-1).entry_hash;
  });

  for (const filters of [
    {},
    { outcome: "failure" },
    { action: "LOGIN", query: "192" },
    { query: "sin1::reads" },
    { limit: 1 },
    { offset: 2 },
    { offset: 10000 },
  ])
    test(JSON.stringify(filters), async () => {
      const log = await same("adminGetAuditLog", { filters });
      assert.equal(log.integrity.valid, true);
    });

  test("pages run newest first, and the summary covers every match", async () => {
    const all = await same("adminGetAuditLog", { filters: { limit: 500 } });
    const page = await same("adminGetAuditLog", {
      filters: { limit: 25, offset: 2 },
    });
    assert.deepEqual(
      page.entries.map((entry) => entry.audit_id),
      all.entries.slice(2, 27).map((entry) => entry.audit_id),
    );
    assert.equal(page.total, all.total);
    assert.deepEqual(page.summary, {
      logins: all.entries.filter(
        (entry) => entry.action === "LOGIN" && entry.outcome === "SUCCESS",
      ).length,
      failures: all.entries.filter((entry) => entry.outcome === "FAILURE")
        .length,
    });
    assert.ok(page.summary.failures > 0, "the fixture holds a failed sign-in");
  });

  test("a missing head is reported the same way", async () => {
    await db.query(
      "update csm.audit_state set head_hash = 'not-the-last-entry'",
    );
    gas.props.AUDIT_HEAD_HASH = "not-the-last-entry";
    const log = await same("adminGetAuditLog", { filters: {} });
    assert.deepEqual(log.integrity.broken, {
      reason: "head",
      row: null,
      auditId: "",
    });
  });
});

describe("authorisation", () => {
  test("every read refuses a missing or wrong token", async () => {
    for (const action of [
      "adminGetOverview",
      "adminGetResponses",
      "adminGetCoaRequests",
      "adminGetServices",
      "adminGetSettings",
      "adminGetServiceStats",
      "adminGetReports",
      "adminGetUsers",
      "adminGetAuditLog",
    ]) {
      const reply = await handleRequest({ action, adminToken: "nope" }, { db });
      assert.equal(
        reply.error,
        "Forbidden: administrator authorization required.",
        action,
      );
    }
  });
});
