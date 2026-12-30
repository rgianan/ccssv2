import React, { useEffect, useRef, useState } from "react";
import {
  Ban,
  Check,
  ClipboardList,
  Download,
  ExternalLink,
  FileSignature,
  FileSpreadsheet,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Upload,
  X,
} from "lucide-react";
import {
  cacheKeys,
  declineCoa,
  generateCoa,
  generateReport,
  getAdminAuditLog,
  getAdminServices,
  getAdminSettings,
  getAdminUsers,
  getCoaRequests,
  getGeneratedReports,
  getServiceStats,
  saveAdminService,
  saveAdminSettings,
  saveAdminUser,
  reopenCoa,
  saveCoaDetails,
  saveServiceStats,
  seedCache,
  uploadCoaTemplate,
  uploadSignature,
} from "../lib/api";
import { COURTESY_TITLES, OTHER_SERVICE_CODE, portalToday } from "../lib/csm";
import { describePeriod } from "./PeriodPicker";
import {
  LoadFailed,
  Pager,
  Skeleton,
  SkeletonLines,
  SkeletonRegion,
  SkeletonTable,
  Snackbar,
  Tip,
} from "./ui";

/** What went wrong, beside the form it happened in. Successes are a Snackbar. */
function Feedback({ error }) {
  return error ? <div className="alert">{error}</div> : null;
}

// ------------------------- Certificates of Appearance ------------------------

/**
 * Whether an email went as intended, by the wording the backend and Worker.gs
 * use. Anything else — it failed, there was no address, an earlier code no
 * longer verifies — is for the office to act on, so its message stays up.
 */
const emailWentWell = (status = "") =>
  /^(Emailed to \S+ with (the certificate attached|a link to the certificate)|The client was (emailed the reason|not emailed))\.$/.test(
    status,
  );

const COA_STATUSES = ["REQUESTED", "ISSUED", "DECLINED", "ERROR"];

/** What each filter actually selects, since the button labels are terse. */
const COA_FILTER_HELP = {
  REQUESTED: "Clients who asked for a certificate that has not been issued yet",
  ISSUED: "Certificates already generated and emailed to the client",
  DECLINED:
    "Requests the office refused, with the reason given. They can be put back in the queue",
  ERROR: "Attempts that failed. Check the details, then try issuing again",
};

/** The queue's words for each status, which are not the stored ones. */
const COA_FILTER_LABEL = {
  REQUESTED: "Awaiting release",
  ISSUED: "Issued",
  DECLINED: "Declined",
  ERROR: "Failed",
};

/**
 * One key per unresolved issuance attempt, held in sessionStorage rather than
 * in component state. The attempt this protects is the one that timed out, and
 * the first thing an administrator does after a timeout is reload the page or
 * switch tabs — either of which would discard an in-memory key and let the
 * next click mint a second certificate and email the client twice.
 */
const ISSUE_KEY_STORE = "csm_coa_issue_keys";

const readIssueKeys = () => {
  try {
    return JSON.parse(sessionStorage.getItem(ISSUE_KEY_STORE) || "{}") || {};
  } catch {
    return {};
  }
};
const writeIssueKeys = (keys) => {
  try {
    sessionStorage.setItem(ISSUE_KEY_STORE, JSON.stringify(keys));
  } catch {
    /* a full or blocked store only costs us the retry guard, not the issuance */
  }
};
const issueKeyFor = (referenceId) => {
  const keys = readIssueKeys();
  if (!keys[referenceId]) {
    keys[referenceId] = globalThis.crypto?.randomUUID
      ? globalThis.crypto.randomUUID()
      : `coa-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    writeIssueKeys(keys);
  }
  return keys[referenceId];
};
const clearIssueKey = (referenceId) => {
  const keys = readIssueKeys();
  if (keys[referenceId]) {
    delete keys[referenceId];
    writeIssueKeys(keys);
  }
};

/**
 * Named once, so the placeholder table and the real one cannot drift apart.
 * No Status column: each tab holds one status and is named for it, so a pill
 * per row only repeated the tab. What a row needs said besides — being issued,
 * why it failed or was declined, edited since issue — goes under the client.
 */
const COA_COLUMNS = ["Client", "Agency", "Purpose", "Date covered", "Actions"];

/** Requests per page, as on Responses and Audit. */
const COA_PAGE_SIZE = 25;

/** The note under a request's client, when its state needs more than its tab. */
function CoaRowNote({ row }) {
  if (row.coaStatus === "PROCESSING")
    return (
      <span className="row-note">
        <span className="status-pill pending">Being issued</span>
        If this stays for more than a few minutes, the attempt was cut off —
        Generate again.
      </span>
    );
  const failure = String(row.coaError || "")
    .replace(/^ERROR:?\s*/i, "")
    .trim();
  if (row.coaStatus?.startsWith("ERROR") && failure)
    return <span className="row-note failed">{failure}</span>;
  if (row.coaStatus === "DECLINED" && row.coaDeclineReason)
    return <span className="row-note">Reason: {row.coaDeclineReason}</span>;
  if (row.detailsChanged)
    return (
      <span className="row-note changed">
        Edited since it was issued — reissue to put the changes on the
        certificate.
      </span>
    );
  return null;
}

export function CertificatePanel({ onError, onQueueChanged = () => {} }) {
  const [rows, setRows] = useState([]),
    [status, setStatus] = useState("REQUESTED"),
    [loading, setLoading] = useState(true),
    [editing, setEditing] = useState(null),
    [declining, setDeclining] = useState(null),
    [busyId, setBusyId] = useState(""),
    [notice, setNotice] = useState(null),
    [error, setError] = useState(""),
    [failed, setFailed] = useState(false),
    [page, setPage] = useState(1);
  const listTop = useRef(null);

  // Each tab opens at its first page. Paged here rather than by the server:
  // the bell shares this read of the whole queue, and a request issued or
  // declined leaves the list without a page boundary moving under the reader.
  useEffect(() => setPage(1), [status]);
  const pageCount = Math.max(1, Math.ceil(rows.length / COA_PAGE_SIZE));
  const shownPage = Math.min(page, pageCount);
  const pageRows = rows.slice(
    (shownPage - 1) * COA_PAGE_SIZE,
    shownPage * COA_PAGE_SIZE,
  );

  // Tracks the filter a response belongs to, so switching tabs quickly cannot
  // leave the slower request's rows sitting under the newer tab.
  const wanted = useRef(status);
  // It is also the default: a certificate takes seconds to issue, and the list
  // read afterwards is the tab open by then, not the one the click was on.
  // Numbered, since two reads can be of the same tab: one sent before a
  // certificate was issued must not land on top of the one sent after.
  const latest = useRef(0);
  const load = (nextStatus = wanted.current, fresh = false) => {
    const request = ++latest.current;
    wanted.current = nextStatus;
    setLoading(true);
    return getCoaRequests({ status: nextStatus }, { fresh })
      .then((result) => {
        if (request !== latest.current) return;
        setRows(result);
        if (failed) onError(null);
        setFailed(false);
      })
      .catch((thrown) => {
        if (request !== latest.current) return;
        // The rows on screen are the previous filter's; under this one they
        // would be requests listed with a status they do not have.
        setRows([]);
        setFailed(true);
        onError(thrown);
      })
      .finally(() => {
        if (request === latest.current) setLoading(false);
      });
  };
  useEffect(() => {
    load(status);
  }, [status]);

  async function issue(row) {
    if (busyId) return;
    setBusyId(row.referenceId);
    setError("");
    setNotice(null);
    try {
      const result = await generateCoa(
        row.referenceId,
        issueKeyFor(row.referenceId),
        row.coaStatus,
      );
      // Resolved, so a later deliberate reissue counts as a new attempt.
      clearIssueKey(row.referenceId);
      setNotice({
        text: `${result.duplicate ? "Already issued" : "Certificate issued"} for ${row.coaName}. ${result.emailStatus || ""}`.trim(),
        keep: !emailWentWell(result.emailStatus),
      });
      await load();
      // One fewer in the queue. Told now rather than at the next poll, so the
      // bell does not go on claiming work that was just finished.
      onQueueChanged();
    } catch (issueError) {
      // The key survives so the next click is recognised as the same attempt.
      setError(issueError.message);
      // A failed request is listed under Failed now, not where it was.
      await load();
      onQueueChanged();
    } finally {
      setBusyId("");
    }
  }

  /**
   * Refuses a request, with the reason the client is given.
   *
   * The dialog closes only on success: a refused decline — an already-issued
   * certificate, a lost session — has to leave the reason on screen, because
   * it is the part nobody wants to type twice.
   */
  async function confirmDecline(event) {
    event.preventDefault();
    if (busyId) return;
    const draft = declining;
    setBusyId(draft.referenceId);
    setError("");
    setNotice(null);
    try {
      const result = await declineCoa({
        referenceId: draft.referenceId,
        reason: draft.reason,
        notify: draft.notify !== false,
      });
      setDeclining(null);
      setNotice({
        text: `Declined the request from ${draft.coaName}. ${result.emailStatus || ""}`.trim(),
        keep: !emailWentWell(result.emailStatus),
      });
      await load();
      onQueueChanged();
    } catch (declineError) {
      setError(declineError.message);
    } finally {
      setBusyId("");
    }
  }

  async function reopen(row) {
    if (busyId) return;
    setBusyId(row.referenceId);
    setError("");
    setNotice(null);
    try {
      await reopenCoa(row.referenceId);
      setNotice({
        text: `${row.coaName}'s request is back in the queue, awaiting release.`,
      });
      await load();
      onQueueChanged();
    } catch (reopenError) {
      setError(reopenError.message);
    } finally {
      setBusyId("");
    }
  }

  /**
   * Closes the dialog and shows the edited row straight away.
   *
   * These are the words that get printed on someone's certificate, so the
   * person editing them wants to see the result, not a spinner. On failure the
   * row goes back to what it was and the dialog reopens with the edit intact,
   * so nothing typed is lost to a failed write.
   */
  async function saveDetails(event) {
    event.preventDefault();
    if (busyId) return;
    const draft = editing;
    // Holds the row's buttons: the new details are on screen already, and a
    // certificate generated before they are stored would print the old ones.
    setBusyId(draft.referenceId);
    setError("");
    setNotice(null);
    const original = rows.find((row) => row.referenceId === draft.referenceId);
    setRows((current) =>
      current.map((row) =>
        row.referenceId === draft.referenceId ? { ...row, ...draft } : row,
      ),
    );
    setEditing(null);
    try {
      const result = await saveCoaDetails(draft);
      // A deliberate change: the next issuance is a new attempt, never a
      // retry of one that timed out before the edit.
      clearIssueKey(draft.referenceId);
      setNotice({
        text: result?.reissueNeeded
          ? "Certificate details saved. The certificate already issued — and what verification shows for it — keep the old details until you reissue."
          : "Certificate details saved.",
        keep: !!result?.reissueNeeded,
      });
      await load();
      // The queue is the same length, but the name the bell lists may not be.
      onQueueChanged();
    } catch (saveError) {
      // That row alone: another tab's rows may be on screen by now.
      setRows((current) =>
        current.map((row) =>
          // No original: the retry was made from another tab, so the row here
          // was never changed.
          original && row.referenceId === draft.referenceId ? original : row,
        ),
      );
      setEditing(draft);
      setError(saveError.message);
    } finally {
      setBusyId("");
    }
  }

  return (
    <section className="stacked">
      <div className="filter-bar">
        {COA_STATUSES.map((option) => (
          <Tip
            key={option}
            placement="bottom"
            align="start"
            text={COA_FILTER_HELP[option] || option}
          >
            <button
              className={status === option ? "active" : ""}
              onClick={() => setStatus(option)}
            >
              {COA_FILTER_LABEL[option] || option}
            </button>
          </Tip>
        ))}
        <Tip
          className="push-right"
          placement="bottom"
          align="end"
          text="Re-read the list"
        >
          <button
            className="mini-button"
            onClick={() => load(status, true)}
            disabled={loading}
          >
            <RefreshCw size={13} /> {loading ? "Loading…" : "Refresh"}
          </button>
        </Tip>
      </div>
      {/* What the chosen filter selects, in words, on every device. The same
          sentence is each filter's tooltip, but tooltips do not show at all
          where the screen cannot hover. */}
      <p className="filter-caption" aria-live="polite">
        {COA_FILTER_HELP[status]}
      </p>

      <Feedback error={error} />
      <Snackbar message={notice} onClose={() => setNotice(null)} />

      {loading && !rows.length ? (
        <SkeletonRegion
          label="Loading certificate requests"
          className="table-card"
        >
          <SkeletonTable columns={COA_COLUMNS} rows={5} />
        </SkeletonRegion>
      ) : failed ? (
        <LoadFailed what="The certificate requests" onRetry={() => load()} />
      ) : (
        <div
          className={`table-card${loading ? " is-refreshing" : ""}`}
          ref={listTop}
        >
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  {/* Plain text, no tooltip. Anything inside .table-scroll is
                      clipped by it, and "Awaiting release" is empty whenever
                      the office is up to date — the state where a bubble had
                      least room and least to say. The buttons below carry
                      their own labels. */}
                  {COA_COLUMNS.map((column, index) => (
                    <th key={index}>{column}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {pageRows.map((row) => (
                  <tr key={row.referenceId}>
                    <td>
                      <strong>
                        {row.coaTitle} {row.coaName}
                      </strong>
                      <small>
                        {row.referenceId} · {row.email}
                      </small>
                      {/* No tooltip: the note wraps, so the whole message is
                          already on screen. */}
                      <CoaRowNote row={row} />
                    </td>
                    <td>{row.coaAgency}</td>
                    <td className="wrap-cell">{row.coaPurpose}</td>
                    <td>{row.coaDateCoverage}</td>
                    <td>
                      {/* The action the queue exists for comes first, so it
                          is never the one that wraps onto a second line. */}
                      <div className="row-actions">
                        {/* A declined request offers the way back instead of
                            the way forward: issuing one the office has
                            refused should take the decision being undone
                            first, so the log reads in the order it happened. */}
                        {row.coaStatus === "DECLINED" ? (
                          <button
                            className="mini-button"
                            disabled={Boolean(busyId)}
                            onClick={() => reopen(row)}
                          >
                            <RotateCcw size={12} />
                            {busyId === row.referenceId
                              ? "Working…"
                              : "Put back in the queue"}
                          </button>
                        ) : (
                          // Every row, not just the busy one: issue() ignores a
                          // second click while one is running, and a button
                          // that looks live but does nothing reads as broken.
                          <button
                            className="mini-button primary"
                            disabled={Boolean(busyId)}
                            onClick={() => issue(row)}
                          >
                            <FileSignature size={12} />
                            {busyId === row.referenceId
                              ? "Working…"
                              : row.coaStatus === "ISSUED"
                                ? "Reissue"
                                : "Generate"}
                          </button>
                        )}
                        <button
                          className="mini-button"
                          disabled={Boolean(busyId)}
                          onClick={() => {
                            // The dialogs show it too, and it is about
                            // whichever request was tried before this one.
                            setError("");
                            setEditing({ ...row });
                          }}
                        >
                          Edit
                        </button>
                        {row.coaLink && (
                          <a
                            className="mini-button"
                            href={row.coaLink}
                            target="_blank"
                            rel="noreferrer"
                          >
                            <ExternalLink size={12} /> PDF
                          </a>
                        )}
                        {/* Nothing to decline once it is in the client's
                            hands — the backend refuses that too. */}
                        {row.coaStatus !== "DECLINED" &&
                          row.coaStatus !== "ISSUED" && (
                            <button
                              className="mini-button"
                              disabled={Boolean(busyId)}
                              onClick={() => {
                                setError("");
                                setDeclining({ ...row });
                              }}
                            >
                              <Ban size={12} /> Decline
                            </button>
                          )}
                      </div>
                    </td>
                  </tr>
                ))}
                {!rows.length && !loading && (
                  <tr>
                    <td colSpan={COA_COLUMNS.length} className="empty-cell">
                      No certificate requests with this status.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <Pager
            page={shownPage}
            pageSize={COA_PAGE_SIZE}
            total={rows.length}
            disabled={loading}
            listRef={listTop}
            onPage={setPage}
          />
        </div>
      )}

      {declining && (
        <div className="modal-backdrop" onClick={() => setDeclining(null)}>
          <form
            className="modal"
            onClick={(event) => event.stopPropagation()}
            onSubmit={confirmDecline}
          >
            <header>
              <h2>Decline this request</h2>
              <button type="button" onClick={() => setDeclining(null)}>
                <X />
              </button>
            </header>
            <div className="modal-body">
              {/* Inside the dialog, not only in the panel behind it. Both of
                  these stay open — or reopen — when a save is refused, and the
                  panel's copy of the message then sits under the backdrop
                  where nobody can read it. */}
              {error && <div className="alert full">{error}</div>}
              {/* One span, deliberately: .notice is a flex row, so a
                  sentence with a <b> in the middle of it becomes three
                  columns side by side instead of a sentence. */}
              <p className="notice full">
                <span>
                  {declining.coaTitle} {declining.coaName} asked for a
                  certificate for{" "}
                  <b>{declining.coaPurpose || "no stated purpose"}</b>
                  {declining.coaAgency ? ` at ${declining.coaAgency}` : ""}. It
                  leaves the queue and is not issued. You can put it back later.
                </span>
              </p>
              <label className="full">
                Reason
                <textarea
                  required
                  autoFocus
                  rows={3}
                  maxLength={500}
                  value={declining.reason || ""}
                  onChange={(event) =>
                    setDeclining((current) => ({
                      ...current,
                      reason: event.target.value,
                    }))
                  }
                  placeholder="Why the office cannot issue this certificate"
                />
                <small>
                  Recorded against the request, shown in the audit log, and sent
                  to the client if you email them. Write it so it reads to the
                  person who asked.
                </small>
              </label>
              <label className="full checkbox-row">
                <input
                  type="checkbox"
                  checked={declining.notify !== false}
                  onChange={(event) =>
                    setDeclining((current) => ({
                      ...current,
                      notify: event.target.checked,
                    }))
                  }
                />
                <span>
                  Email {declining.email || "the client"} the reason
                  <small>
                    Leave this on unless the request was not a genuine one —
                    otherwise nobody ever hears back.
                  </small>
                </span>
              </label>
            </div>
            <footer>
              <button
                type="button"
                className="button ghost"
                onClick={() => setDeclining(null)}
              >
                Cancel
              </button>
              <button
                className="button primary"
                disabled={Boolean(busyId) || !(declining.reason || "").trim()}
              >
                <Ban size={16} />
                {busyId ? "Declining…" : "Decline request"}
              </button>
            </footer>
          </form>
        </div>
      )}

      {editing && (
        <div className="modal-backdrop" onClick={() => setEditing(null)}>
          <form
            className="modal"
            onClick={(event) => event.stopPropagation()}
            onSubmit={saveDetails}
          >
            <header>
              <h2>Certificate details</h2>
              <button type="button" onClick={() => setEditing(null)}>
                <X />
              </button>
            </header>
            <div className="modal-body">
              {/* Inside the dialog, not only in the panel behind it. Both of
                  these stay open — or reopen — when a save is refused, and the
                  panel's copy of the message then sits under the backdrop
                  where nobody can read it. */}
              {error && <div className="alert full">{error}</div>}
              {editing.coaStatus === "ISSUED" && (
                <p className="notice full">
                  This certificate has already been issued. Saving updates the
                  register only; reissue to send a corrected certificate. A
                  corrected certificate gets a new verification code, and the
                  old one stops verifying.
                </p>
              )}
              <label>
                Title
                <select
                  value={editing.coaTitle || "Mr."}
                  onChange={(event) =>
                    setEditing({ ...editing, coaTitle: event.target.value })
                  }
                >
                  {COURTESY_TITLES.map((title) => (
                    <option key={title}>{title}</option>
                  ))}
                </select>
              </label>
              <label>
                Name of client
                <input
                  required
                  value={editing.coaName || ""}
                  onChange={(event) =>
                    setEditing({ ...editing, coaName: event.target.value })
                  }
                />
              </label>
              <label className="full">
                Agency
                <input
                  required
                  value={editing.coaAgency || ""}
                  onChange={(event) =>
                    setEditing({ ...editing, coaAgency: event.target.value })
                  }
                />
              </label>
              <label className="full">
                Purpose
                <input
                  required
                  value={editing.coaPurpose || ""}
                  onChange={(event) =>
                    setEditing({ ...editing, coaPurpose: event.target.value })
                  }
                />
                <small>Completes “…for the purpose of ___.”</small>
              </label>
              <label>
                Date from
                <input
                  type="date"
                  required
                  max={portalToday()}
                  value={editing.coaDateFrom || ""}
                  onChange={(event) =>
                    setEditing({ ...editing, coaDateFrom: event.target.value })
                  }
                />
              </label>
              <label>
                Date to (optional)
                <input
                  type="date"
                  min={editing.coaDateFrom || ""}
                  value={editing.coaDateTo || ""}
                  onChange={(event) =>
                    setEditing({ ...editing, coaDateTo: event.target.value })
                  }
                />
              </label>
            </div>
            <footer>
              <button
                type="button"
                className="button ghost"
                onClick={() => setEditing(null)}
              >
                Cancel
              </button>
              <Tip
                align="end"
                text="Save these details. They are what the certificate will print."
              >
                <button className="button primary">
                  <Check size={16} /> Save details
                </button>
              </Tip>
            </footer>
          </form>
        </div>
      )}
    </section>
  );
}

// -------------------------------- Reports ------------------------------------

export function ReportsPanel({ period, onError }) {
  const [stats, setStats] = useState([]),
    [reports, setReports] = useState([]),
    [loading, setLoading] = useState(true),
    [saving, setSaving] = useState(false),
    [generating, setGenerating] = useState(false),
    [notice, setNotice] = useState(null),
    [error, setError] = useState(""),
    [failed, setFailed] = useState(false),
    [attempt, setAttempt] = useState(0);

  // Guarded: switching period twice quickly must not let the abandoned request
  // overwrite the current one, nor raise an error for results already gone.
  useEffect(() => {
    let stale = false;
    setLoading(true);
    setNotice(null);
    Promise.all([getServiceStats(period), getGeneratedReports()])
      .then(([serviceStats, generated]) => {
        if (stale) return;
        setStats(serviceStats);
        setReports(generated);
        if (failed) onError(null);
        setFailed(false);
      })
      .catch((thrown) => {
        if (stale) return;
        // The rows on screen belong to the period that was showing before.
        // Left in place they sat under the new period's heading, and Save
        // counts or Generate report wrote them to it — one quarter's clients
        // and transactions filed as another's.
        setStats([]);
        setFailed(true);
        onError(thrown);
      })
      .finally(() => {
        if (!stale) setLoading(false);
      });
    return () => {
      stale = true;
    };
  }, [period.type, period.year, period.quarter, attempt]);

  const updateStat = (serviceId, key, value) =>
    setStats((rows) =>
      rows.map((row) =>
        row.service_id === serviceId ? { ...row, [key]: value } : row,
      ),
    );

  async function persist() {
    setSaving(true);
    setError("");
    setNotice(null);
    try {
      await saveServiceStats(period, stats);
      setNotice({ text: "Client and transaction counts saved." });
    } catch (saveError) {
      setError(saveError.message);
    } finally {
      setSaving(false);
    }
  }

  async function build() {
    setGenerating(true);
    setError("");
    setNotice(null);
    try {
      // Persist first: the workbook reads these counts from the sheet, so an
      // unsaved edit would silently not appear in the generated report.
      await saveServiceStats(period, stats);
      const report = await generateReport(period);
      setNotice({
        text: `Report ready: ${report.name}. ${report.accessNote || ""}`.trim(),
        keep: !!report.accessNote,
      });
      // Opening is a convenience, not the record — the workbook is listed
      // below either way, and accessNote explains a refused share.
      if (report.url && !report.accessNote)
        window.open(report.url, "_blank", "noreferrer");
      // Its own failure: the report exists, and "could not generate" would
      // have it generated a second time.
      await getGeneratedReports().then(setReports, () =>
        setError(
          "The report was generated, but the list below could not be refreshed. Reload the page to see it.",
        ),
      );
    } catch (buildError) {
      setError(buildError.message);
    } finally {
      setGenerating(false);
    }
  }

  if (loading)
    return (
      <SkeletonRegion label="Loading report inputs" className="stacked">
        <article className="panel">
          <div className="panel-head">
            <div>
              <Skeleton width={196} height={16} />
              <Skeleton
                width={300}
                height={11}
                style={{ display: "block", marginTop: 9 }}
              />
            </div>
            <Skeleton width={150} height={40} />
          </div>
          <SkeletonTable
            columns={["Program", "Clients", "Transactions"]}
            rows={5}
          />
        </article>
        <article className="panel">
          <div className="panel-head">
            <Skeleton width={168} height={16} />
          </div>
          <SkeletonTable
            columns={["Report", "Period", "Generated", ""]}
            rows={3}
          />
        </article>
      </SkeletonRegion>
    );

  if (failed)
    return (
      <LoadFailed
        what={`The counts for ${describePeriod(period)}`}
        onRetry={() => setAttempt((count) => count + 1)}
      />
    );

  return (
    <section className="stacked">
      <Feedback error={error} />
      <Snackbar message={notice} onClose={() => setNotice(null)} />

      {/* Two numbered steps, in the order they are done. Save counts used to
          sit at the top of this card, a screen away from Generate report —
          which saves the same counts first anyway — so the page offered two
          buttons for one job and no sign of which came first. */}
      <article className="panel">
        <div className="panel-head step-head">
          <span className="step-number" aria-hidden="true">
            1
          </span>
          <div>
            <h2>Check the counts for {describePeriod(period)}</h2>
            <p>
              Respondents come from the survey. Clients served and volume of
              transactions are office records: enter them here.
            </p>
          </div>
        </div>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Program</th>
                <th className="numeric">Respondents</th>
                <th>No. of clients</th>
                <th>Volume of transactions</th>
                <th className="remarks-column">Remarks</th>
              </tr>
            </thead>
            <tbody>
              {stats.map((row) => (
                <tr key={row.service_id}>
                  <td className="program-cell">
                    <strong>{row.code}</strong>
                    <small title={row.name_en}>{row.name_en}</small>
                    {row.in_charter === false && (
                      <small>Not in the report</small>
                    )}
                  </td>
                  <td className="numeric">{row.respondents}</td>
                  <td>
                    <input
                      type="number"
                      min="0"
                      step="1"
                      className="cell-input"
                      value={row.clients ?? ""}
                      onChange={(event) =>
                        updateStat(
                          row.service_id,
                          "clients",
                          event.target.value,
                        )
                      }
                      aria-label={`Clients served for ${row.code}`}
                    />
                  </td>
                  <td>
                    <input
                      type="number"
                      min="0"
                      step="1"
                      className="cell-input"
                      value={row.transactions ?? ""}
                      onChange={(event) =>
                        updateStat(
                          row.service_id,
                          "transactions",
                          event.target.value,
                        )
                      }
                      aria-label={`Transactions for ${row.code}`}
                    />
                  </td>
                  <td>
                    <input
                      className="cell-input wide"
                      value={row.remarks ?? ""}
                      onChange={(event) =>
                        updateStat(
                          row.service_id,
                          "remarks",
                          event.target.value,
                        )
                      }
                      aria-label={`Remarks for ${row.code}`}
                    />
                  </td>
                </tr>
              ))}
              {!stats.length && (
                <tr>
                  <td colSpan={5} className="empty-cell">
                    No programs configured yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="panel-foot">
          <p>
            Generating saves these counts first, so saving here is only for
            coming back to them later.
          </p>
          <button
            className="button secondary"
            onClick={persist}
            disabled={saving}
          >
            {saving ? "Saving…" : "Save counts"}
          </button>
        </div>
      </article>

      <article className="panel generate-panel">
        <div className="step-head">
          <span className="step-number" aria-hidden="true">
            2
          </span>
          <div>
            <h2>Generate the CSM Summary Report</h2>
            <p>
              An Excel workbook in the ARTA layout: a CSM Summary sheet, a DATA
              sheet, and one worksheet per main program listed in the Citizen’s
              Charter, for <b>{describePeriod(period)}</b>. It saves the counts
              above first, and takes a few seconds.
            </p>
          </div>
        </div>
        <button
          className="button primary large"
          onClick={build}
          disabled={generating}
        >
          <FileSpreadsheet size={18} />
          {generating ? "Generating…" : "Generate report"}
        </button>
      </article>

      <article className="panel">
        <div className="panel-head">
          <h2>Generated reports</h2>
          <p>{reports.length} workbooks</p>
        </div>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Report</th>
                <th>Period</th>
                <th>Generated</th>
                <th>By</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {reports.map((report) => (
                <tr key={report.report_id}>
                  <td>
                    <strong>{report.name}</strong>
                  </td>
                  <td>{report.period_label}</td>
                  <td>{report.created_at}</td>
                  <td>{report.created_by}</td>
                  <td>
                    <a
                      className="mini-button"
                      href={report.url}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <Download size={12} /> Open
                    </a>
                  </td>
                </tr>
              ))}
              {!reports.length && (
                <tr>
                  <td colSpan={5} className="empty-cell">
                    No reports generated yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </article>
    </section>
  );
}

// ------------------------------ Main programs --------------------------------

const blankService = {
  service_id: "",
  code: "",
  name_en: "",
  name_tl: "",
  category: "main",
  active: true,
  in_charter: true,
  has_fees: false,
  sort_order: "",
};

export function ServicesPanel({ onError }) {
  const [services, setServices] = useState([]),
    [loading, setLoading] = useState(true),
    [form, setForm] = useState(blankService),
    [saving, setSaving] = useState(false),
    [pendingId, setPendingId] = useState(""),
    [saved, setSaved] = useState(null),
    [error, setError] = useState(""),
    [failed, setFailed] = useState(false);

  const load = () =>
    getAdminServices()
      .then((list) => {
        setServices(list);
        if (failed) onError(null);
        setFailed(false);
      })
      .catch((thrown) => {
        setFailed(true);
        onError(thrown);
      });
  useEffect(() => {
    load().finally(() => setLoading(false));
  }, []);
  const retry = () => {
    setLoading(true);
    load().finally(() => setLoading(false));
  };
  // Edit fills the form, which on a narrow screen is below the list — so it
  // is brought into view and given the cursor rather than changing unseen.
  const formRef = useRef(null);
  const showForm = () =>
    requestAnimationFrame(() => {
      formRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      formRef.current
        ?.querySelector("input, select, textarea")
        ?.focus({ preventScroll: true });
    });

  /**
   * Shows the change in the list before the server has confirmed it.
   *
   * Apps Script takes about a second to write and another to read back, so
   * this used to be: press Add, watch an unchanged list, wait, watch it
   * change. The row now appears at once and is marked as still saving. If the
   * write fails the list is put back exactly as it was and the form is
   * refilled, so nothing is lost and nothing pretends to have been saved.
   */
  async function save(event) {
    event.preventDefault();
    setSaving(true);
    setError("");
    setSaved(null);

    const previous = services;
    const draft = form;
    // A provisional id for a new row, replaced by the real one on confirmation.
    const optimisticId = draft.service_id || `pending-${Date.now()}`;
    const optimistic = { ...draft, service_id: optimisticId };
    setServices((current) =>
      current.some((service) => service.service_id === optimisticId)
        ? current.map((service) =>
            service.service_id === optimisticId ? optimistic : service,
          )
        : [...current, optimistic],
    );
    setPendingId(optimisticId);
    setForm(blankService);

    try {
      await saveAdminService(draft);
      setSaved({
        text: `${draft.code} ${draft.service_id ? "updated" : "added"}.`,
      });
      // Read back rather than patching the provisional row in place: the
      // server assigns the id and the sort order, and the list is ordered by
      // the latter.
      await load();
    } catch (saveError) {
      setServices(previous);
      setForm(draft);
      setError(saveError.message);
    } finally {
      setPendingId("");
      setSaving(false);
    }
  }

  return (
    <section className="superadmin-grid">
      {/* The list first: it is what this tab is opened to check, and it used to
          sit after a full "add" form — below it, on a narrow screen. The form
          is beside the list on a wide screen and under it on a narrow one. */}
      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Configured programs</h2>
            <p>
              {loading
                ? "Loading…"
                : failed
                  ? "Not loaded"
                  : `${services.length} ${services.length === 1 ? "entry" : "entries"}`}
            </p>
          </div>
        </div>
        {loading ? (
          <SkeletonTable
            columns={["Program", "Category", "Status", ""]}
            rows={5}
          />
        ) : failed ? (
          <LoadFailed inline what="The programs" onRetry={retry} />
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Program</th>
                  <th>Category</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {services.map((service) => {
                  const pending = service.service_id === pendingId;
                  return (
                    <tr
                      key={service.service_id}
                      className={pending ? "row-pending" : ""}
                    >
                      <td>
                        <strong>{service.code}</strong>
                        <small>{service.name_en}</small>
                      </td>
                      <td>
                        {service.category === "main" ? "Main program" : "Other"}
                        {service.has_fees && <small>Charges a fee</small>}
                        {service.in_charter === false && (
                          <small>Not in the report</small>
                        )}
                      </td>
                      <td>
                        {pending ? (
                          <span className="status-pill pending">Saving…</span>
                        ) : (
                          <Tip
                            text={
                              service.active
                                ? "Offered on the client form."
                                : "Hidden from the client form. Existing responses keep it."
                            }
                          >
                            <span
                              tabIndex={0}
                              className={`status-pill ${service.active ? "enabled" : "disabled"}`}
                            >
                              {service.active ? "Active" : "Hidden"}
                            </span>
                          </Tip>
                        )}
                      </td>
                      <td>
                        <button
                          className="mini-button"
                          disabled={pending}
                          onClick={() => {
                            setError("");
                            setForm({
                              ...service,
                              has_fees: service.has_fees === true,
                              in_charter: service.in_charter !== false,
                              sort_order: service.sort_order ?? "",
                            });
                            showForm();
                          }}
                        >
                          Edit
                        </button>
                      </td>
                    </tr>
                  );
                })}
                {!services.length && (
                  <tr>
                    <td colSpan={4} className="empty-cell">
                      No programs configured yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <form className="panel" onSubmit={save} ref={formRef}>
        <div className="panel-head">
          <div>
            <h2>{form.service_id ? "Edit program" : "Add a main program"}</h2>
            <p>
              Main programs listed in the Citizen’s Charter get their own
              worksheet and their own row in the CSM Summary Report.
            </p>
          </div>
          {form.service_id && (
            <button
              type="button"
              className="button ghost"
              onClick={() => setForm(blankService)}
            >
              Cancel
            </button>
          )}
        </div>
        <Feedback error={error} />
        <label>
          Short code <b>*</b>
          <input
            required
            maxLength={24}
            value={form.code}
            onChange={(event) =>
              setForm({ ...form, code: event.target.value.toUpperCase() })
            }
            placeholder="SIAP 3"
          />
          <small>
            Used as the report row label and worksheet name. Keep it short and
            stable — changing it starts a new series in the report.
          </small>
        </label>
        <label>
          Name (English) <b>*</b>
          <textarea
            required
            value={form.name_en}
            onChange={(event) =>
              setForm({ ...form, name_en: event.target.value })
            }
            placeholder="Application for …"
          />
        </label>
        <label>
          Name (Filipino)
          <textarea
            value={form.name_tl}
            onChange={(event) =>
              setForm({ ...form, name_tl: event.target.value })
            }
            placeholder="Aplikasyon para sa …"
          />
          <small>Shown when a client switches the form to Filipino.</small>
        </label>
        <div className="field-grid">
          <label>
            Category
            <select
              value={form.category}
              onChange={(event) =>
                setForm({ ...form, category: event.target.value })
              }
              disabled={form.code === OTHER_SERVICE_CODE}
            >
              <option value="main">Main program</option>
              <option value="other">Other services</option>
            </select>
          </label>
          <label>
            Sort order
            <input
              type="number"
              min="0"
              value={form.sort_order}
              onChange={(event) =>
                setForm({ ...form, sort_order: event.target.value })
              }
              placeholder="10"
            />
          </label>
        </div>
        <div className="field-grid">
          <label className="toggle-label">
            <input
              type="checkbox"
              checked={form.active}
              onChange={(event) =>
                setForm({ ...form, active: event.target.checked })
              }
            />{" "}
            Offered on the client form
          </label>
          <label className="toggle-label">
            <input
              type="checkbox"
              checked={form.in_charter}
              onChange={(event) =>
                setForm({ ...form, in_charter: event.target.checked })
              }
            />{" "}
            Listed in the Office’s Citizen’s Charter
          </label>
        </div>
        <small className="field-note">
          Only programs listed in the Citizen’s Charter are in the CSM Summary
          Report. Untick it and the program’s responses and counts are left out
          of the report and its totals; nothing is deleted.
        </small>
        <label className="toggle-label">
          <input
            type="checkbox"
            checked={form.has_fees}
            onChange={(event) =>
              setForm({ ...form, has_fees: event.target.checked })
            }
          />{" "}
          This program charges a fee
        </label>
        <small className="field-note">
          Only programs that charge a fee are asked SQD5 — “I paid a reasonable
          amount of fees for my transaction.” Everyone else is recorded as N/A,
          which the report excludes from every average rather than counting as
          zero. Clients of a program that does charge one cannot answer N/A —
          everybody who transacts there pays.
        </small>
        <button className="button primary" disabled={saving}>
          {saving
            ? "Saving…"
            : form.service_id
              ? "Update program"
              : "Add program"}
        </button>
      </form>
      <Snackbar message={saved} onClose={() => setSaved(null)} />
    </section>
  );
}

// -------------------------------- Settings -----------------------------------

/**
 * No placeholder text. These held named members of staff as examples, which put
 * real people's names into every empty field — an unset signatory read as a set
 * one at a glance, and the wrong name would have gone unnoticed until it was
 * printed on a certificate. The labels already say what each field is.
 */
const SETTING_FIELDS = [
  ["office_name", "Office name"],
  ["coa_signatory", "Certificate signatory"],
  ["coa_designation", "Signatory designation"],
  ["report_prepared_by", "Report prepared by"],
  ["report_prepared_title", "Prepared by — position"],
  ["report_reviewed_by", "Report reviewed by"],
  ["report_reviewed_title", "Reviewed by — position"],
  ["report_approved_by", "Report approved by"],
  ["report_approved_title", "Approved by — position"],
];

/** Whose name signs a certificate, and the files it is built from. */
const SIGNING_FIELDS = ["coa_signatory", "coa_designation"];

export function SettingsPanel({ onError, canSign = false }) {
  const [settings, setSettings] = useState({}),
    [loading, setLoading] = useState(true),
    [saving, setSaving] = useState(false),
    [uploading, setUploading] = useState(""),
    [notice, setNotice] = useState(null),
    [error, setError] = useState(""),
    [failed, setFailed] = useState(false),
    [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setLoading(true);
    getAdminSettings()
      .then((stored) => {
        setSettings(stored);
        if (failed) onError(null);
        setFailed(false);
      })
      .catch((thrown) => {
        // Not a blank form: every field empty with Save beside it reads as
        // the office's settings having been wiped.
        setFailed(true);
        onError(thrown);
      })
      .finally(() => setLoading(false));
  }, [attempt]);

  async function save(event) {
    event.preventDefault();
    setSaving(true);
    setError("");
    setNotice(null);
    try {
      // Only the fields on this form that this account may change. The whole
      // record carried the template and e-signature as they were when the page
      // opened, and put them back over one uploaded since from another window.
      const stored = await saveAdminSettings(
        Object.fromEntries(
          SETTING_FIELDS.filter(
            ([key]) => canSign || !SIGNING_FIELDS.includes(key),
          ).map(([key]) => [key, settings[key] || ""]),
        ),
      );
      setSettings(stored);
      seedCache(cacheKeys.settings, stored);
      setNotice({ text: "Settings saved." });
    } catch (saveError) {
      setError(saveError.message);
    } finally {
      setSaving(false);
    }
  }

  async function upload(kind, file) {
    if (!file) return;
    setUploading(kind);
    setError("");
    setNotice(null);
    try {
      const result =
        kind === "template"
          ? await uploadCoaTemplate(file)
          : await uploadSignature(file);
      const [idKey, nameKey] =
        kind === "template"
          ? ["coa_template_id", "coa_template_name"]
          : ["coa_signature_id", "coa_signature_name"];
      // Only the upload's own two keys. Sending the whole form saved whatever
      // was half-typed in the other fields as a side effect of choosing a
      // file — including a signatory name nobody had meant to commit yet.
      const stored = await saveAdminSettings({
        [idKey]: result.id,
        [nameKey]: result.name,
      });
      setSettings((current) => ({
        ...current,
        [idKey]: stored[idKey],
        [nameKey]: stored[nameKey],
      }));
      seedCache(cacheKeys.settings, stored);
      setNotice({ text: `${result.name} uploaded.` });
    } catch (uploadError) {
      setError(uploadError.message);
    } finally {
      setUploading("");
    }
  }

  if (loading)
    return (
      <SkeletonRegion label="Loading office settings" className="stacked">
        <article className="panel">
          <div className="panel-head">
            <div>
              <Skeleton width={186} height={16} />
              <Skeleton
                width={330}
                height={11}
                style={{ display: "block", marginTop: 9 }}
              />
            </div>
            <Skeleton width={124} height={40} />
          </div>
          <div className="settings-grid">
            {Array.from({ length: 9 }, (_, index) => (
              <div key={index}>
                <Skeleton width="52%" height={11} />
                <Skeleton
                  height={44}
                  style={{ display: "block", marginTop: 8, width: "100%" }}
                />
              </div>
            ))}
          </div>
        </article>
        <article className="panel">
          <div className="panel-head">
            <Skeleton width={210} height={16} />
          </div>
          <SkeletonLines lines={3} />
        </article>
      </SkeletonRegion>
    );

  if (failed)
    return (
      <LoadFailed
        what="The office settings"
        onRetry={() => setAttempt((count) => count + 1)}
      />
    );

  return (
    <form className="stacked" onSubmit={save}>
      <Feedback error={error} />
      <Snackbar message={notice} onClose={() => setNotice(null)} />
      <article className="panel">
        <div className="panel-head">
          <div>
            <h2>Office and signatories</h2>
            <p>
              These values fill the certificate placeholders and the report's
              prepared / reviewed / approved block.
            </p>
          </div>
          <button className="button primary" disabled={saving}>
            {saving ? "Saving…" : "Save settings"}
          </button>
        </div>
        <div className="settings-grid">
          {SETTING_FIELDS.map(([key, label]) => {
            const locked = SIGNING_FIELDS.includes(key) && !canSign;
            return (
              <label key={key}>
                {label}
                <input
                  value={settings[key] || ""}
                  disabled={locked}
                  onChange={(event) =>
                    setSettings({ ...settings, [key]: event.target.value })
                  }
                />
                {locked && <small>Only a superadmin can change this.</small>}
              </label>
            );
          })}
        </div>
      </article>

      <article className="panel">
        <div className="panel-head">
          <div>
            <h2>Certificate of Appearance template</h2>
            <p>
              Upload the Word template. Supported placeholders:{" "}
              <code>
                {
                  "{{title}} {{name_of_client}} {{agency}} {{purpose}} {{date_coverage}} {{date_issued}} {{signatory}} {{designation}} {{Timestamp}}"
                }
              </code>
              , plus the optional <code>{"{{VerificationCode}}"}</code> and{" "}
              <code>{"{{QRCode}}"}</code>.
            </p>
          </div>
        </div>
        <div className="upload-row">
          <label className="upload">
            <Upload />
            <div>
              <strong>
                {settings.coa_template_name || "No template uploaded"}
              </strong>
              <span>
                {uploading === "template"
                  ? "Uploading…"
                  : "Word .docx or .doc, up to 3 MB"}
              </span>
            </div>
            <input
              type="file"
              accept=".docx,.doc"
              disabled={!canSign || Boolean(uploading)}
              onChange={(event) => {
                const file = event.target.files?.[0];
                // Emptied, or choosing the same file again after a failed
                // upload changes nothing and so does nothing.
                event.target.value = "";
                upload("template", file);
              }}
            />
          </label>
          <label className="upload">
            <FileSignature />
            <div>
              <strong>
                {settings.coa_signature_name || "No e-signature uploaded"}
              </strong>
              <span>
                {uploading === "signature"
                  ? "Uploading…"
                  : "PNG, JPG, or WebP up to 2 MB — fills {{Signature}}"}
              </span>
            </div>
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              disabled={!canSign || Boolean(uploading)}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                upload("signature", file);
              }}
            />
          </label>
        </div>
      </article>
    </form>
  );
}

// --------------------------------- Users -------------------------------------

const blankUser = {
  user_id: "",
  name: "",
  role: "admin",
  email: "",
  active: true,
  password: "",
};

export function UsersPanel({ onError }) {
  const [users, setUsers] = useState([]),
    [loading, setLoading] = useState(true),
    [form, setForm] = useState(blankUser),
    [saving, setSaving] = useState(false),
    [notice, setNotice] = useState(null),
    [error, setError] = useState(""),
    [failed, setFailed] = useState(false);
  const load = () =>
    getAdminUsers()
      .then((list) => {
        setUsers(list);
        if (failed) onError(null);
        setFailed(false);
      })
      .catch((thrown) => {
        setFailed(true);
        onError(thrown);
      });
  useEffect(() => {
    load().finally(() => setLoading(false));
  }, []);
  const retry = () => {
    setLoading(true);
    load().finally(() => setLoading(false));
  };
  // Edit fills the form, which on a narrow screen is below the list — so it
  // is brought into view and given the cursor rather than changing unseen.
  const formRef = useRef(null);
  const showForm = () =>
    requestAnimationFrame(() => {
      formRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      formRef.current
        ?.querySelector("input, select, textarea")
        ?.focus({ preventScroll: true });
    });
  // Deliberately not optimistic. Everywhere else an optimistic row that fails
  // to save is an inconvenience; here it would show an account as created,
  // or as deactivated, when it is neither — and someone would act on that.
  async function save(event) {
    event.preventDefault();
    setSaving(true);
    setError("");
    setNotice(null);
    try {
      await saveAdminUser(form);
      setNotice({
        text: !form.user_id
          ? "User added."
          : form.password
            ? "User updated. Any other sessions signed in with the old password have been ended."
            : "User updated.",
      });
      setForm(blankUser);
      await load();
    } catch (saveError) {
      setError(saveError.message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="superadmin-grid">
      {/* The list first: it is what this tab is opened to check, and it used to
          sit after a full "add" form — below it, on a narrow screen. The form
          is beside the list on a wide screen and under it on a narrow one. */}
      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Administrator accounts</h2>
            <p>
              {loading
                ? "Loading…"
                : failed
                  ? "Not loaded"
                  : `${users.length} ${users.length === 1 ? "account" : "accounts"}`}
            </p>
          </div>
        </div>
        {loading ? (
          <SkeletonTable
            columns={["User", "Role", "Status", "Updated", ""]}
            rows={4}
          />
        ) : failed ? (
          <LoadFailed
            inline
            what="The administrator accounts"
            onRetry={retry}
          />
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>User</th>
                  <th>Role</th>
                  <th>Status</th>
                  <th>Updated</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {users.map((user) => (
                  <tr key={user.user_id || user.email}>
                    <td>
                      <strong>{user.name}</strong>
                      <small>
                        {user.email}
                        <br />
                        {user.user_id}
                      </small>
                    </td>
                    <td>{user.role}</td>
                    <td>
                      <span
                        className={`status-pill ${user.active ? "enabled" : "disabled"}`}
                      >
                        {user.active ? "Active" : "Inactive"}
                      </span>
                    </td>
                    <td>{user.updated_at || user.created_at || "—"}</td>
                    <td>
                      <button
                        className="mini-button"
                        onClick={() => {
                          setError("");
                          setForm({ ...user, password: "" });
                          showForm();
                        }}
                      >
                        Edit
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <form className="panel" onSubmit={save} ref={formRef}>
        <div className="panel-head">
          <div>
            <h2>{form.user_id ? "Edit user" : "Add user"}</h2>
            <p>Passwords are stored only as salted hashes.</p>
          </div>
          {form.user_id && (
            <button
              type="button"
              className="button ghost"
              onClick={() => setForm(blankUser)}
            >
              Cancel
            </button>
          )}
        </div>
        <Feedback error={error} />
        <Snackbar message={notice} onClose={() => setNotice(null)} />
        <label>
          Name <b>*</b>
          <input
            required
            value={form.name}
            onChange={(event) => setForm({ ...form, name: event.target.value })}
          />
        </label>
        <label>
          Email <b>*</b>
          <input
            required
            type="email"
            disabled={Boolean(form.user_id)}
            value={form.email}
            onChange={(event) =>
              setForm({ ...form, email: event.target.value })
            }
          />
        </label>
        <label>
          Role <b>*</b>
          <select
            value={form.role}
            onChange={(event) => setForm({ ...form, role: event.target.value })}
          >
            <option value="admin">Admin</option>
            <option value="superadmin">Superadmin</option>
          </select>
        </label>
        <label>
          {form.user_id ? "New password (optional)" : "Temporary password *"}
          <input
            required={!form.user_id}
            minLength={12}
            type="password"
            value={form.password}
            onChange={(event) =>
              setForm({ ...form, password: event.target.value })
            }
            autoComplete="new-password"
          />
          <small>At least 12 characters.</small>
        </label>
        <label className="toggle-label">
          <input
            type="checkbox"
            checked={form.active}
            onChange={(event) =>
              setForm({ ...form, active: event.target.checked })
            }
          />{" "}
          Active account
        </label>
        <button className="button primary" disabled={saving}>
          {saving ? "Saving…" : form.user_id ? "Update user" : "Add user"}
        </button>
      </form>
    </section>
  );
}

// --------------------------------- Audit -------------------------------------

/**
 * Where the chain broke and what that means, from the first break the backend
 * found. "A row may have been edited or deleted" left the reader to search a
 * log of hundreds of entries for a change that might not exist.
 *
 * Worded for either backend: the row is counted as the Audit sheet numbered
 * its rows, so an entry carried over from the sheet points at the same row of
 * the archived copy.
 */
function describeChainBreak(broken) {
  const where = broken?.row
    ? `${broken.auditId ? `Entry ${broken.auditId}` : "An entry"} (row ${broken.row} of the log)`
    : "";
  switch (broken?.reason) {
    case "contents":
      return `${where} no longer matches what was recorded — it was changed after it was written.`;
    case "link":
      return `${where} does not follow the entry before it — an entry between them was deleted, inserted or moved.`;
    case "head":
      return "The log ends before the most recent entry that was recorded — the last entries were deleted.";
    case "secret":
      return "The audit signing key is not configured, so no entry can be checked.";
    default:
      return "An entry may have been edited or deleted.";
  }
}

/** Entries per page, newest first, as on Responses and Certificates. */
const AUDIT_PAGE_SIZE = 25;

export function AuditPanel({ onError }) {
  const [data, setData] = useState(null),
    [filters, setFilters] = useState({
      action: "",
      outcome: "",
      query: "",
      limit: AUDIT_PAGE_SIZE,
      offset: 0,
    }),
    [loading, setLoading] = useState(true),
    [failed, setFailed] = useState(false);
  const listTop = useRef(null);
  // The filters the entries on screen were asked for. The search box holds
  // text nobody has searched for yet; turning a page or pressing Refresh must
  // not apply it part-way down a list it was never the search for.
  const shown = useRef(filters);
  // Two filters changed in quick succession are two requests, and the slower
  // answer must not replace the newer one.
  const latest = useRef(0);
  const load = async (nextFilters = shown.current) => {
    const request = ++latest.current;
    shown.current = nextFilters;
    setLoading(true);
    try {
      const result = await getAdminAuditLog(nextFilters);
      if (request !== latest.current) return;
      setData(result);
      if (failed) onError(null);
      setFailed(false);
    } catch (loadError) {
      if (request !== latest.current) return;
      // Not the previous filter's entries under this one, and not an empty
      // log: with nothing loaded the heading read "0 matching records · chain
      // integrity warning", a verdict on a chain nobody had checked.
      setData(null);
      setFailed(true);
      onError(loadError);
    } finally {
      if (request === latest.current) setLoading(false);
    }
  };
  useEffect(() => {
    load();
  }, []);
  const entries = data?.entries || [];
  // Counted by the server across every matching entry; the rows on screen are
  // one page of them.
  const failures = data?.summary?.failures ?? 0;
  const logins = data?.summary?.logins ?? 0;
  // A new filter starts again at the newest entries.
  const updateFilter = (key, value) => {
    const next = { ...filters, [key]: value, offset: 0 };
    setFilters(next);
    if (key !== "query") load(next);
  };
  const turnPage = (page) => {
    const offset = (page - 1) * AUDIT_PAGE_SIZE;
    setFilters({ ...filters, offset });
    load({ ...shown.current, offset });
  };
  if (failed && !loading)
    return <LoadFailed what="The audit log" onRetry={() => load()} />;
  return (
    <section className="stacked">
      <section className="stats">
        <article>
          <span>Matching events</span>
          <strong>{data?.total ?? 0}</strong>
          <i className="brand">
            <ClipboardList />
          </i>
        </article>
        <article>
          <span>Successful logins</span>
          <strong>{logins}</strong>
          <i className="teal">
            <ShieldCheck />
          </i>
        </article>
        <article>
          <span>Failed actions</span>
          <strong>{failures}</strong>
          <i className="gold">
            <X />
          </i>
        </article>
      </section>
      <section className="table-card" ref={listTop}>
        <div className="table-tools">
          <div>
            <h2>Administrator audit trail</h2>
            {/* No verdict until there is a log to give one on: this read
                "chain integrity warning" for as long as the first load took,
                every time the tab was opened. */}
            {data ? (
              <p>
                {data.total || 0} matching records · chain integrity{" "}
                <b
                  className={
                    data.integrity?.valid ? "integrity-good" : "integrity-bad"
                  }
                >
                  {data.integrity?.valid ? "verified" : "warning"}
                </b>
              </p>
            ) : (
              <p>Loading the audit trail…</p>
            )}
          </div>
          <div className="audit-filters">
            <select
              value={filters.action}
              onChange={(event) => updateFilter("action", event.target.value)}
            >
              <option value="">All actions</option>
              {/* Mirrors AUDITED_ACTIONS_ in Code.gs. The backend does not
                  publish the list, so an action added there has to be added
                  here too, or its entries reach the log and are then not
                  findable by the one control that filters it. */}
              {[
                "LOGIN",
                "LOGOUT",
                "SERVICE_SAVE",
                "SETTINGS_SAVE",
                "COA_GENERATE",
                "COA_UPDATE",
                "COA_DECLINE",
                "COA_REOPEN",
                "RESPONSE_RECLASSIFY",
                "REPORT_GENERATE",
                "SERVICE_STATS_SAVE",
                "USER_SAVE",
                "TEMPLATE_UPLOAD",
                "SIGNATURE_UPLOAD",
                "DATA_RESET",
              ].map((action) => (
                <option key={action} value={action}>
                  {action}
                </option>
              ))}
            </select>
            <select
              value={filters.outcome}
              onChange={(event) => updateFilter("outcome", event.target.value)}
            >
              <option value="">All outcomes</option>
              <option value="SUCCESS">Success</option>
              <option value="FAILURE">Failure</option>
            </select>
            <form
              className="audit-search"
              onSubmit={(event) => {
                event.preventDefault();
                const next = { ...filters, offset: 0 };
                setFilters(next);
                load(next);
              }}
            >
              <input
                value={filters.query}
                onChange={(event) =>
                  setFilters({ ...filters, query: event.target.value })
                }
                placeholder="Actor, target, request ID…"
                aria-label="Search audit records"
              />
              <button className="mini-button">Search</button>
            </form>
            <button
              className="mini-button"
              onClick={() => load()}
              disabled={loading}
            >
              {loading ? "Loading…" : "Refresh"}
            </button>
          </div>
        </div>
        {data?.integrity && !data.integrity.valid && (
          <div className="audit-integrity-warning">
            <ShieldCheck />
            {data.integrity.dropped > 0 ? (
              <>
                {data.integrity.dropped} audit{" "}
                {data.integrity.dropped === 1 ? "entry" : "entries"} could not
                be written, so this log has known gaps
                {data.integrity.droppedLast
                  ? ` (most recently ${data.integrity.droppedLast})`
                  : ""}
                . Check the server log for the reason.
              </>
            ) : (
              <>
                The audit hash chain does not match.{" "}
                {describeChainBreak(data.integrity.broken)}
              </>
            )}
          </div>
        )}
        <div className="table-scroll">
          <table className="audit-table">
            <thead>
              <tr>
                <th>Timestamp</th>
                <th>Actor</th>
                <th>Action</th>
                <th>Target</th>
                <th>Outcome</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => (
                <tr key={entry.audit_id}>
                  <td>{entry.timestamp}</td>
                  <td>
                    <strong>{entry.actor_email || "—"}</strong>
                    <small>{entry.actor_role}</small>
                  </td>
                  <td>{entry.action}</td>
                  <td>
                    {entry.target_type}
                    <small>{entry.target_id}</small>
                  </td>
                  <td>
                    <span
                      className={`status-pill ${entry.outcome === "SUCCESS" ? "enabled" : "failed"}`}
                    >
                      {entry.outcome}
                    </span>
                  </td>
                  <td className="wrap-cell">
                    {JSON.stringify(entry.details || {})}
                  </td>
                </tr>
              ))}
              {!entries.length && (
                <tr>
                  <td colSpan={6} className="empty-cell">
                    No audit records match these filters.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <Pager
          page={filters.offset / AUDIT_PAGE_SIZE + 1}
          pageSize={AUDIT_PAGE_SIZE}
          total={data?.total || 0}
          disabled={loading}
          listRef={listTop}
          onPage={turnPage}
        />
      </section>
    </section>
  );
}
