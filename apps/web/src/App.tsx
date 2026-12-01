import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  ArrowUpRight,
  CalendarClock,
  Check,
  ChevronDown,
  Clock3,
  LogOut,
  Mail,
  Plus,
  Search,
  Send,
  Settings,
  Upload,
  Users,
  X,
  LoaderCircle,
  MessageSquareText,
} from "lucide-react";
import { parseRecipients } from "./recipients";
type User = { id: string; name: string; email: string; avatar?: string };
type Sender = { id: string; email: string; name?: string };
type Email = {
  id: string;
  recipient: string;
  subject: string;
  status: string;
  scheduledAt: string;
  sentAt?: string;
  previewUrl?: string;
  error?: string;
  sender: Sender;
};
const API = (
  import.meta.env.VITE_API_URL || "http://localhost:4000"
).replace(/\/+$/, "");
async function api<T>(path: string, opts: RequestInit = {}): Promise<T> {
  const r = await fetch(`${API}${path}`, {
    credentials: "include",
    ...opts,
    headers: { "content-type": "application/json", ...opts.headers },
  });
  if (!r.ok)
    throw new Error(
      (await r.json().catch(() => ({}))).error ||
        `Request failed (${r.status})`,
    );
  return r.json();
}
export default function App() {
  const [user, setUser] = useState<User | null>(null),
    [senders, setSenders] = useState<Sender[]>([]),
    [emails, setEmails] = useState<Email[]>([]),
    [tab, setTab] = useState<"scheduled" | "sent" | "attention">("scheduled"),
    [query, setQuery] = useState(""),
    [compose, setCompose] = useState(false),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [slack, setSlack] = useState(false),
    [page, setPage] = useState(1),
    [total, setTotal] = useState(0);
  async function load() {
    setLoading(true);
    try {
      const u = await api<User>("/api/me");
      setUser(u);
      const s = await api<Sender[]>("/api/senders");
      setSenders(s);
      const d = await api<{ emails: Email[]; total: number }>(
        `/api/emails?status=${tab === "sent" ? "SENT" : tab === "attention" ? "ATTENTION" : "SCHEDULED"}&q=${encodeURIComponent(query)}&page=${page}`,
      );
      setEmails(d.emails);
      setTotal(d.total);
      const st = await api<{ connected: boolean }>("/api/slack/status");
      setSlack(st.connected);
      setError("");
    } catch (e) {
      if ((e as Error).message.includes("Authentication")) setUser(null);
      else setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void load();
  }, [tab, page, query]);
  const greeting = useMemo(
    () =>
      new Intl.DateTimeFormat("en", {
        weekday: "long",
        month: "long",
        day: "numeric",
      }).format(new Date()),
    [],
  );
  async function addSender() {
    const email = window.prompt("Sender email address");
    if (!email) return;
    try {
      await api("/api/senders", {
        method: "POST",
        body: JSON.stringify({ email }),
      });
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  if (!user)
    return (
      <main className="login">
        <div className="login-card">
          <div className="brand" aria-label="MailQueue">
            <img className="brand-mark" src="/mailqueue-mark.svg" alt="" />
            <span>MailQueue</span>
          </div>
          <div className="login-art">
            <div className="orbit orbit-a" />
            <div className="orbit orbit-b" />
            <div className="mail-ill">
              <Mail size={45} />
              <span />
            </div>
            <div className="float f1">
              <Send size={17} />
            </div>
            <div className="float f2">
              <Check size={17} />
            </div>
          </div>
          <p className="eyebrow">ASYNCHRONOUS EMAIL DELIVERY</p>
          <h1>
            Email delivery,
            <br />
            on your schedule.
          </h1>
          <p className="muted centered">
            Reliable email scheduling, powered by asynchronous job processing.
          </p>
          <a className="google-btn" href={`${API}/auth/google`}>
            <span className="google-g">G</span>Continue with Google
            <ArrowUpRight size={16} />
          </a>
          <p className="legal">
            By continuing, you agree to our Terms of Service and Privacy Policy.
          </p>
        </div>
        <span className="login-foot">MailQueue — schedule with confidence.</span>
      </main>
    );
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand side-brand" aria-label="MailQueue">
          <img className="brand-mark" src="/mailqueue-mark.svg" alt="" />
          <span>MailQueue</span>
        </div>
        <button className="workspace">
          <span className="workspace-dot">A</span>
          <span className="workspace-label">
            <b>MailQueue workspace</b>
            <small>Email delivery</small>
          </span>
          <ChevronDown size={15} />
        </button>
        <div className="nav-label">WORKSPACE</div>
        <nav>
          <button
            className="nav-item active"
            onClick={() => setTab("scheduled")}
          >
            <CalendarClock size={18} />
            Email campaigns
          </button>
          <button className="nav-sub" onClick={() => setTab("scheduled")}>
            Scheduled emails
          </button>
          <button className="nav-sub" onClick={() => setTab("sent")}>
            Sent emails
          </button>
          <button className="nav-item" onClick={() => setCompose(true)}>
            <Users size={18} />
            Contacts
          </button>
          <button
            className="nav-item"
            onClick={() =>
              document
                .getElementById("settings")
                ?.scrollIntoView({ behavior: "smooth" })
            }
          >
            <Settings size={18} />
            Settings
          </button>
        </nav>
        <div className="sidebar-bottom">
          <div className="usage">
            <div className="usage-top">
              <span>Monthly usage</span>
              <span>0 / 500</span>
            </div>
            <div className="progress">
              <i />
            </div>
            <button className="upgrade">
              Upgrade your plan <ArrowUpRight size={14} />
            </button>
          </div>
          <button
            className="profile"
            onClick={async () => {
              await api("/auth/logout", { method: "POST" });
              setUser(null);
            }}
          >
            {user.avatar ? (
              <img src={user.avatar} />
            ) : (
              <span className="avatar">{user.name[0]}</span>
            )}
            <span>
              <b>{user.name}</b>
              <small>{user.email}</small>
            </span>
            <LogOut size={16} />
          </button>
        </div>
      </aside>
      <main className="main">
        <header>
          <div>
            <div className="date-line">{greeting}</div>
            <h1>Good morning, {user.name.split(" ")[0]} ✦</h1>
            <p className="muted">
              Here's what's happening with your outreach today.
            </p>
          </div>
          <div className="header-actions">
            <button className="outline" onClick={() => void addSender()}>
              Add sender
            </button>
            <button className="primary" onClick={() => setCompose(true)}>
              <Plus size={18} />
              Compose email
            </button>
          </div>
        </header>
        <section className="metrics">
          <div className="metric">
            <div className="metric-title">
              <span>Scheduled</span>
              <span className="metric-icon lilac">
                <CalendarClock size={18} />
              </span>
            </div>
            <div className="metric-value">
              {tab === "scheduled" ? total : "—"}
              <small> emails</small>
            </div>
            <div className="metric-note">
              <span className="dot purple" />
              Queued and ready to send
            </div>
          </div>
          <div className="metric">
            <div className="metric-title">
              <span>Sent this month</span>
              <span className="metric-icon green">
                <Send size={17} />
              </span>
            </div>
            <div className="metric-value">
              {tab === "sent" ? total : "—"}
              <small> emails</small>
            </div>
            <div className="metric-note">
              <span className="dot emerald" />
              Successfully delivered to SMTP
            </div>
          </div>
          <div className="metric">
            <div className="metric-title">
              <span>Delivery activity</span>
              <span className="metric-icon peach">
                <Activity size={18} />
              </span>
            </div>
            <div className="metric-value">
              —<small> %</small>
            </div>
            <div className="metric-note">
              <span className="dot orange" />
              Based on sent emails
            </div>
          </div>
        </section>
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>Email activity</h2>
              <p className="muted">Manage and keep track of your emails.</p>
            </div>
            <button className="outline" onClick={() => setCompose(true)}>
              <Plus size={16} /> New campaign
            </button>
          </div>
          <div className="toolbar">
            <div className="tabs">
              <button
                className={tab === "scheduled" ? "selected" : ""}
                onClick={() => {
                  setPage(1);
                  setTab("scheduled");
                }}
              >
                Scheduled
              </button>
              <button
                className={tab === "sent" ? "selected" : ""}
                onClick={() => {
                  setPage(1);
                  setTab("sent");
                }}
              >
                Sent
              </button>
              <button
                className={tab === "attention" ? "selected" : ""}
                onClick={() => {
                  setPage(1);
                  setTab("attention");
                }}
              >
                Needs attention
              </button>
            </div>
            <label className="search">
              <Search size={16} />
              <input
                placeholder="Search emails..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <kbd>⌘ K</kbd>
            </label>
            <button className="filter" onClick={() => setPage(1)}>
              Last 30 days <ChevronDown size={15} />
            </button>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>RECIPIENT</th>
                  <th>SUBJECT</th>
                  <th>
                    {tab === "sent"
                      ? "SENT AT"
                      : tab === "attention"
                        ? "LAST UPDATED"
                        : "SCHEDULED FOR"}
                  </th>
                  <th>STATUS</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr>
                    <td colSpan={5} className="empty">
                      <LoaderCircle className="spin" />
                      Loading emails...
                    </td>
                  </tr>
                ) : emails.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="empty">
                      <span className="empty-icon">
                        <Mail size={22} />
                      </span>
                      <b>
                        No{" "}
                        {tab === "attention"
                          ? "emails needing attention"
                          : `${tab} emails`}{" "}
                        yet
                      </b>
                      <span>
                        {tab === "attention"
                          ? "Failed or ambiguous deliveries will appear here."
                          : "When you schedule emails, they'll show up here."}
                      </span>
                      <button
                        className="outline"
                        onClick={() => setCompose(true)}
                      >
                        <Plus size={15} />
                        Compose your first email
                      </button>
                    </td>
                  </tr>
                ) : (
                  emails.map((e) => (
                    <tr key={e.id}>
                      <td>
                        <span className="recipient-avatar">
                          {e.recipient[0].toUpperCase()}
                        </span>
                        <span className="recipient">{e.recipient}</span>
                      </td>
                      <td className="subject">{e.subject}</td>
                      <td>
                        {new Date(
                          tab === "sent"
                            ? e.sentAt || e.scheduledAt
                            : e.scheduledAt,
                        ).toLocaleString([], {
                          month: "short",
                          day: "numeric",
                          hour: "numeric",
                          minute: "2-digit",
                        })}
                      </td>
                      <td>
                        <span
                          className={`status ${e.status.toLowerCase()}`}
                          title={e.error}
                        >
                          <i />
                          {e.status.toLowerCase()}
                        </span>
                      </td>
                      <td>
                        {e.previewUrl && (
                          <a href={e.previewUrl} target="_blank">
                            Preview
                          </a>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          <div className="table-foot">
            <span>
              Showing {emails.length ? (page - 1) * 25 + 1 : 0}–
              {Math.min(page * 25, total)} of {total} emails
            </span>
            <div>
              <button
                className="page-btn"
                disabled={page <= 1}
                onClick={() => setPage(page - 1)}
              >
                Previous
              </button>
              <button
                className="page-btn"
                disabled={page * 25 >= total}
                onClick={() => setPage(page + 1)}
              >
                Next
              </button>
            </div>
          </div>
        </section>
        <section className="integrations" id="settings">
          <div>
            <div className="integration-icon slack">
              <MessageSquareText size={20} />
            </div>
            <div>
              <b>Slack notifications</b>
              <p className="muted">
                Get notified when a sender hits the hourly limit.
              </p>
            </div>
          </div>
          {slack ? (
            <button
              className="outline danger"
              onClick={async () => {
                await api("/api/slack", { method: "DELETE" });
                setSlack(false);
              }}
            >
              Disconnect Slack
            </button>
          ) : (
            <button
              className="outline"
              onClick={() => (location.href = `${API}/auth/slack`)}
            >
              Connect Slack <ArrowUpRight size={15} />
            </button>
          )}
        </section>
        {error && (
          <div className="toast error">
            {error}
            <button onClick={() => setError("")}>
              <X size={15} />
            </button>
          </div>
        )}
      </main>
      {compose && (
        <Compose
          senders={senders}
          onClose={() => setCompose(false)}
          onDone={() => {
            setCompose(false);
            void load();
          }}
        />
      )}
    </div>
  );
}
function Compose({
  senders,
  onClose,
  onDone,
}: {
  senders: Sender[];
  onClose: () => void;
  onDone: () => void;
}) {
  const [senderId, setSender] = useState(senders[0]?.id || ""),
    [file, setFile] = useState(""),
    [recipients, setRecipients] = useState<string[]>([]),
    [subject, setSubject] = useState(""),
    [body, setBody] = useState(""),
    [start, setStart] = useState(() =>
      new Date(Date.now() + 3600000).toISOString().slice(0, 16),
    ),
    [spacing, setSpacing] = useState(1000),
    [hourly, setHourly] = useState(100),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  function parse(text: string) {
    const { valid, invalid } = parseRecipients(text);
    setRecipients(valid);
    setFile(
      valid.length
        ? `${valid.length} valid recipient${valid.length === 1 ? "" : "s"}${invalid ? `; ${invalid} invalid entr${invalid === 1 ? "y" : "ies"} skipped` : ""}`
        : "No valid email addresses found",
    );
  }
  async function upload(f?: File) {
    if (!f) return;
    const t = await f.text();
    parse(t);
  }
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (!senderId) {
      setError("Add a sender email first.");
      return;
    }
    if (!recipients.length) {
      setError("Upload a CSV or text file with valid email addresses.");
      return;
    }
    setBusy(true);
    try {
      const r = await api<{ accepted: number; invalid: number }>(
        "/api/emails",
        {
          method: "POST",
          body: JSON.stringify({
            senderId,
            recipients,
            subject,
            body,
            startAt: new Date(start).toISOString(),
            spacingMs: spacing,
            hourlyLimit: hourly,
          }),
        },
      );
      setFile(
        `Scheduled ${r.accepted} emails (${r.invalid} invalid entries skipped)`,
      );
      setTimeout(onDone, 700);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <form className="modal" onSubmit={submit}>
        <div className="modal-head">
          <div>
            <div className="eyebrow">NEW CAMPAIGN</div>
            <h2>Compose email</h2>
            <p className="muted">
              Create a message and choose when it should go out.
            </p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose}>
            <X />
          </button>
        </div>
        <div className="modal-body">
          <label>
            From
            <select
              value={senderId}
              onChange={(e) => setSender(e.target.value)}
            >
              <option value="">Select sender</option>
              {senders.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name ? `${s.name} — ` : ""}
                  {s.email}
                </option>
              ))}
            </select>
          </label>
          <label>
            Recipients
            <div className="upload-box">
              <input
                type="file"
                accept=".csv,.txt,text/plain,text/csv"
                onChange={(e) => void upload(e.target.files?.[0])}
              />
              <Upload size={20} />
              <b>Upload a CSV or text file</b>
              <span>
                {file ||
                  "Email addresses are validated; duplicates are removed."}
              </span>
            </div>
            <small>{recipients.length} accepted recipients</small>
          </label>
          <label>
            Subject
            <input
              required
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="A thoughtful subject line"
            />
          </label>
          <label>
            Message
            <textarea
              required
              rows={5}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="Write your email..."
            />
          </label>
          <div className="field-row">
            <label>
              Start date & time
              <input
                type="datetime-local"
                required
                value={start}
                onChange={(e) => setStart(e.target.value)}
              />
            </label>
            <label>
              Delay between sends (ms)
              <input
                type="number"
                min="0"
                value={spacing}
                onChange={(e) => setSpacing(+e.target.value)}
              />
            </label>
          </div>
          <label>
            Hourly sender limit
            <input
              type="number"
              min="1"
              max="10000"
              value={hourly}
              onChange={(e) => setHourly(+e.target.value)}
            />
            <small>System limit currently configured by the server.</small>
          </label>
          {error && <div className="form-error">{error}</div>}
        </div>
        <div className="modal-foot">
          <span className="muted">
            <Clock3 size={15} /> {recipients.length} recipients
          </span>
          <div>
            <button type="button" className="outline" onClick={onClose}>
              Cancel
            </button>
            <button className="primary" disabled={busy}>
              {busy ? (
                <LoaderCircle className="spin" size={16} />
              ) : (
                <Send size={16} />
              )}
              Schedule emails
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
