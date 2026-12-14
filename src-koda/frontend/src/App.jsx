import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

const PANELS = ["Chat", "Approvals", "Activity"];

function Icon({ name, size = 18 }) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.7,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": true,
  };
  if (name === "chat") {
    return <svg {...common}><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H5l-2 2v-9.5A7.5 7.5 0 0 1 10.5 4h2A7.5 7.5 0 0 1 20 11.5Z" /><path d="M8 11h8M8 14.5h5" /></svg>;
  }
  if (name === "approvals") {
    return <svg {...common}><path d="M12 3.5 19 6v5.5c0 4.1-2.8 7.4-7 9-4.2-1.6-7-4.9-7-9V6l7-2.5Z" /><path d="m9 11.5 2 2 4-4" /></svg>;
  }
  if (name === "activity") {
    return <svg {...common}><path d="M4 12h3l2-6 4 12 2-6h5" /></svg>;
  }
  if (name === "sun") {
    return <svg {...common}><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42" /></svg>;
  }
  return <svg {...common}><path d="M20.5 15.5A8.5 8.5 0 0 1 8.5 3.5 8.5 8.5 0 1 0 20.5 15.5Z" /></svg>;
}

async function getJson(url, options) {
  const response = await fetch(url, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status})`);
  return body;
}

function formatTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : new Intl.DateTimeFormat(undefined, {
        hour: "numeric",
        minute: "2-digit",
        month: "short",
        day: "numeric",
      }).format(date);
}

function PageHeading({ title, theme, onToggleTheme }) {
  return (
    <header className="panel-heading">
      <h1>{title}</h1>
      <button
        className="theme-toggle"
        type="button"
        onClick={onToggleTheme}
        aria-label={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
        title={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
      >
        <Icon name={theme === "light" ? "moon" : "sun"} size={17} />
      </button>
    </header>
  );
}

function ChatPanel({ records, onSend, sending, error, theme, onToggleTheme }) {
  const [message, setMessage] = useState("");
  const conversationRef = useRef(null);
  const conversation = useMemo(
    () =>
      records.filter(
        (record) =>
          record.direction === "incoming" || record.direction === "outgoing"
      ),
    [records]
  );
  useLayoutEffect(() => {
    const element = conversationRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [conversation.length]);
  const repliedTo = new Set(
    conversation
      .filter((record) => record.direction === "outgoing" && record.inReplyTo)
      .map((record) => record.inReplyTo)
  );

  async function submit(event) {
    event.preventDefault();
    const text = message.trim();
    if (!text || sending) return;
    if (await onSend(text)) setMessage("");
  }

  return (
    <section className="chat-panel">
      <PageHeading title="Chat" theme={theme} onToggleTheme={onToggleTheme} />

      <div className="conversation" aria-live="polite" ref={conversationRef}>
        {conversation.length === 0 && (
          <div className="empty-state">
            <h2>How can I help?</h2>
            <p>Ask a question or tell Koda what you need.</p>
          </div>
        )}
        {conversation.map((record) => (
          <article
            className={`message-row ${record.direction === "incoming" ? "user-row" : "agent-row"}`}
            key={record.id}
          >
            <div className="message-content">
              <div className="message-meta">
                <span>{record.direction === "incoming" ? "You" : "Koda"}</span>
                <time>{formatTime(record.createdAt)}</time>
                {record.status === "error" && <span className="error-tag">Error</span>}
              </div>
              <div className="message-bubble">
                <p>{record.message}</p>
                {record.attachment && (
                  <a
                    className="download-card"
                    href={`/api/attachments/${encodeURIComponent(record.attachment.id)}`}
                  >
                    <span className="file-icon">↓</span>
                    <span>
                      <strong>{record.attachment.name}</strong>
                      <small>{Math.ceil(record.attachment.size / 1024)} KB · Download</small>
                    </span>
                  </a>
                )}
              </div>
            </div>
            {record.direction === "incoming" &&
              record.status === "processing" &&
              !repliedTo.has(record.id) && (
                <div className="thinking"><span /> Koda is working…</div>
              )}
          </article>
        ))}
      </div>

      {error && <div className="inline-error">{error}</div>}
      <form className="composer" onSubmit={submit}>
        <textarea
          aria-label="Message"
          placeholder="Message Koda…"
          maxLength={10000}
          rows={2}
          value={message}
          onChange={(event) => setMessage(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              event.currentTarget.form.requestSubmit();
            }
          }}
        />
        <div className="composer-footer">
          <span>Enter to send · Shift + Enter for a new line</span>
          <button className="send-button" type="submit" disabled={!message.trim() || sending}>
            {sending ? "Sending…" : "Send"} <span aria-hidden="true">↑</span>
          </button>
        </div>
      </form>
    </section>
  );
}

function ApprovalPanel({ approvals, onDecision, pending, theme, onToggleTheme }) {
  return (
    <section className="content-panel">
      <PageHeading title="Approvals" theme={theme} onToggleTheme={onToggleTheme} />
      {approvals.length === 0 ? (
        <div className="empty-state">
          <h2>No pending approvals</h2>
          <p>Requests that need your permission will appear here.</p>
        </div>
      ) : (
        <div className="approval-list">
          {approvals.map((approval) => (
            <article className="approval-card" key={approval.id}>
              <div className="approval-card-top">
                <h2>{approval.title || "Permission required"}</h2>
                <time>{formatTime(approval.createdAt)}</time>
              </div>
              <p>{approval.message}</p>
              <div className="approval-actions">
                <button
                  className="deny-button"
                  disabled={pending === approval.id}
                  onClick={() => onDecision(approval.id, "deny")}
                >
                  Deny
                </button>
                <button
                  className="approve-button"
                  disabled={pending === approval.id}
                  onClick={() => onDecision(approval.id, "approve")}
                >
                  {pending === approval.id ? "Saving…" : "Approve"}
                </button>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function ActivityPanel({ records, theme, onToggleTheme }) {
  const newestFirst = [...records].reverse();
  return (
    <section className="content-panel">
      <PageHeading title="Activity" theme={theme} onToggleTheme={onToggleTheme} />
      {newestFirst.length === 0 ? (
        <div className="empty-state">
          <h2>No activity yet</h2>
          <p>Agent actions and approval decisions will appear here.</p>
        </div>
      ) : (
        <div className="activity-list">
          {newestFirst.map((record) => (
            <article className="activity-item" key={record.id}>
              <span className="activity-dot" />
              <p>{record.message}</p>
              <time>{formatTime(record.createdAt)}</time>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

export default function App() {
  const [activePanel, setActivePanel] = useState("Chat");
  const [theme, setTheme] = useState(
    () => window.localStorage.getItem("koda-theme") || "light"
  );
  const [history, setHistory] = useState([]);
  const [approvals, setApprovals] = useState([]);
  const [logs, setLogs] = useState([]);
  const [sending, setSending] = useState(false);
  const [approvalPending, setApprovalPending] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    window.localStorage.setItem("koda-theme", theme);
  }, [theme]);

  const refresh = useCallback(async () => {
    try {
      const [historyResult, approvalResult, logResult] = await Promise.all([
        getJson("/api/history"),
        getJson("/api/approvals"),
        getJson("/api/logs"),
      ]);
      setHistory(historyResult.records);
      setApprovals(approvalResult.approvals);
      setLogs(logResult.records);
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const events = new EventSource("/api/events");
    events.onmessage = () => void refresh();
    return () => events.close();
  }, [refresh]);

  async function sendMessage(message) {
    setSending(true);
    setError("");
    try {
      await getJson("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message }),
      });
      await refresh();
      return true;
    } catch (requestError) {
      setError(requestError.message);
      return false;
    } finally {
      setSending(false);
    }
  }

  async function decide(id, decision) {
    setApprovalPending(id);
    setError("");
    try {
      await getJson(`/api/approvals/${encodeURIComponent(id)}/${decision}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      await refresh();
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setApprovalPending("");
    }
  }

  return (
    <main className="app-shell" data-theme={theme}>
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">K</div>
          <strong>Koda</strong>
        </div>
        <nav aria-label="Main navigation">
          {PANELS.map((panel) => (
            <button
              className={`nav-item ${activePanel === panel ? "active" : ""}`}
              key={panel}
              onClick={() => {
                setActivePanel(panel);
                setError("");
              }}
            >
              <span className="nav-icon">{<Icon name={panel.toLowerCase()} />}</span>
              {panel}
              {panel === "Approvals" && approvals.length > 0 && (
                <span className="nav-count">{approvals.length}</span>
              )}
            </button>
          ))}
        </nav>
      </aside>

      <div className="main-content">
        {activePanel === "Chat" && (
          <ChatPanel
            records={history}
            onSend={sendMessage}
            sending={sending}
            error={error}
            theme={theme}
            onToggleTheme={() => setTheme(theme === "light" ? "dark" : "light")}
          />
        )}
        {activePanel === "Approvals" && (
          <>
            <ApprovalPanel
              approvals={approvals}
              onDecision={decide}
              pending={approvalPending}
              theme={theme}
              onToggleTheme={() => setTheme(theme === "light" ? "dark" : "light")}
            />
            {error && <div className="inline-error content-error">{error}</div>}
          </>
        )}
        {activePanel === "Activity" && (
          <>
            <ActivityPanel
              records={logs}
              theme={theme}
              onToggleTheme={() => setTheme(theme === "light" ? "dark" : "light")}
            />
            {error && <div className="inline-error content-error">{error}</div>}
          </>
        )}
      </div>
    </main>
  );
}
