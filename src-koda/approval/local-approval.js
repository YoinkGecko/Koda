import crypto from "node:crypto";

export function createLocalApprovalManager({
  appendRecord,
  publish = () => {},
  timeoutMs = 120000,
}) {
  const pending = new Map();

  async function request(question, title, relatedId) {
    const request = {
      id: crypto.randomUUID(),
      inReplyTo: relatedId,
      direction: "approval_request",
      message: question,
      title,
      status: "pending",
      createdAt: new Date().toISOString(),
    };

    let resolveDecision;
    const decisionPromise = new Promise((resolve) => {
      resolveDecision = resolve;
    });
    const entry = { request, resolveDecision, timer: null };
    pending.set(request.id, entry);

    try {
      await appendRecord(request);
      publish({ type: "approval", record: request });
    } catch (error) {
      pending.delete(request.id);
      throw error;
    }

    entry.timer = setTimeout(() => {
      void settle(request.id, "timed_out").catch((error) => {
        console.error("Could not record approval timeout:", error.message);
        const current = pending.get(request.id);
        if (current) {
          pending.delete(request.id);
          current.resolveDecision({
            approved: false,
            decision: "timed_out",
            requestId: request.id,
          });
        }
      });
    }, timeoutMs);

    return decisionPromise;
  }

  async function settle(requestId, decision) {
    if (decision !== "approved" && decision !== "denied" && decision !== "timed_out") {
      throw new Error("Approval decision must be approved or denied");
    }
    const entry = pending.get(requestId);
    if (!entry) return false;

    clearTimeout(entry.timer);
    pending.delete(requestId);
    const response = {
      id: crypto.randomUUID(),
      inReplyTo: requestId,
      direction: "approval_response",
      message: decision,
      status: decision,
      createdAt: new Date().toISOString(),
    };
    try {
      await appendRecord(response);
      publish({ type: "approval", record: response });
    } catch (error) {
      entry.resolveDecision({
        approved: false,
        decision: "recording_failed",
        requestId,
      });
      throw error;
    }

    entry.resolveDecision({
      approved: decision === "approved",
      decision,
      requestId,
    });
    return true;
  }

  function listPending() {
    return [...pending.values()].map(({ request }) => request);
  }

  return { request, settle, listPending };
}
