import {
  App,
  ItemView,
  Modal,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  WorkspaceLeaf,
  requestUrl,
  setIcon,
} from "obsidian";

// ─── Constants ────────────────────────────────────────────────────────────────
const VIEW_CHAT = "gchat-native-view";
const POLL_MS   = 8000;

const SCOPES = [
  "https://www.googleapis.com/auth/chat.spaces.readonly",
  "https://www.googleapis.com/auth/chat.messages",
  "https://www.googleapis.com/auth/chat.memberships",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/contacts.readonly",
].join(" ");

// ─── Settings ─────────────────────────────────────────────────────────────────
interface GChatSettings {
  clientId: string;
  clientSecret: string;
  accessToken: string;
  refreshToken: string;
  tokenExpiry: number;
  activeSpaceName: string;
  openIn: "right" | "left" | "tab" | "floating";
}

const DEFAULT_SETTINGS: GChatSettings = {
  clientId: "",
  clientSecret: "",
  accessToken: "",
  refreshToken: "",
  tokenExpiry: 0,
  activeSpaceName: "",
  openIn: "right",
};

// ─── API types ────────────────────────────────────────────────────────────────
interface Space {
  name: string;           // "spaces/XXXXX"
  displayName: string;
  type: string;           // ROOM | DIRECT_MESSAGE | GROUP_CHAT
  spaceType?: string;
}

interface Message {
  name: string;           // "spaces/X/messages/Y"
  text?: string;
  formattedText?: string;
  createTime: string;
  sender: {
    name: string;
    displayName: string;
    type: string;
  };
}

interface UserProfile {
  name: string;
  displayName: string;
  photos?: { url: string }[];
}

// ─── OAuth + API client ───────────────────────────────────────────────────────
class GoogleChatAPI {
  private plugin: GoogleChatPlugin;
  private _userNameCache = new Map<string, string>();

  constructor(plugin: GoogleChatPlugin) {
    this.plugin = plugin;
  }

  get settings() { return this.plugin.settings; }

  isAuthed(): boolean {
    return !!this.settings.accessToken;
  }

  authUrl(): string {
    const params = new URLSearchParams({
      client_id:     this.settings.clientId,
      redirect_uri:  "http://localhost",
      response_type: "code",
      scope:         SCOPES,
      access_type:   "offline",
      prompt:        "consent",
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
  }

  async exchangeCode(code: string): Promise<void> {
    const resp = await requestUrl({
      url:    "https://oauth2.googleapis.com/token",
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id:     this.settings.clientId,
        client_secret: this.settings.clientSecret,
        redirect_uri:  "http://localhost",
        grant_type:    "authorization_code",
      }).toString(),
    });
    if (resp.status >= 400) throw new Error(resp.json?.error_description ?? resp.text);
    this.applyTokens(resp.json);
    await this.plugin.saveSettings();
  }

  private async refreshAccessToken(): Promise<void> {
    if (!this.settings.refreshToken) throw new Error("Not authenticated. Sign in first.");
    const resp = await requestUrl({
      url:    "https://oauth2.googleapis.com/token",
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id:     this.settings.clientId,
        client_secret: this.settings.clientSecret,
        refresh_token: this.settings.refreshToken,
        grant_type:    "refresh_token",
      }).toString(),
    });
    if (resp.status >= 400) throw new Error("Token refresh failed. Re-authenticate in settings.");
    this.applyTokens(resp.json);
    await this.plugin.saveSettings();
  }

  private applyTokens(json: Record<string, unknown>) {
    this.settings.accessToken  = json.access_token as string;
    this.settings.tokenExpiry  = Date.now() + ((json.expires_in as number) * 1000);
    if (json.refresh_token) this.settings.refreshToken = json.refresh_token as string;
  }

  private async token(): Promise<string> {
    if (!this.settings.accessToken) throw new Error("Not signed in. Go to Settings → Google Chat.");
    if (Date.now() > this.settings.tokenExpiry - 60000) await this.refreshAccessToken();
    return this.settings.accessToken;
  }

  private async get<T>(url: string): Promise<T> {
    const tok  = await this.token();
    let resp: any;
    try {
      resp = await requestUrl({ url, headers: { Authorization: `Bearer ${tok}` }, throw: false });
    } catch(e) {
      throw new Error(`Network error: ${e}`);
    }
    if (resp.status === 401) {
      await this.refreshAccessToken();
      return this.get(url);
    }
    if (resp.status >= 400) { throw new Error(`${resp.status}: ${resp.text}`); }
    return resp.json as T;
  }

  private async post<T>(url: string, body: unknown): Promise<T> {
    const tok  = await this.token();
    const resp = await requestUrl({
      url,
      method:  "POST",
      headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
      body:    JSON.stringify(body),
    });
    if (resp.status >= 400) { throw new Error(`${resp.status}: ${resp.text}`); }
    return resp.json as T;
  }

  async listSpaces(): Promise<Space[]> {
    const data = await this.get<{ spaces?: Space[] }>(
      "https://chat.googleapis.com/v1/spaces?pageSize=100"
    );
    return data.spaces ?? [];
  }

  async getMessages(spaceName: string, pageToken?: string): Promise<{ messages: Message[]; nextPageToken?: string }> {
    let url = `https://chat.googleapis.com/v1/${spaceName}/messages?pageSize=50&orderBy=createTime desc`;
    if (pageToken) url += `&pageToken=${pageToken}`;
    const data = await this.get<{ messages?: Message[]; nextPageToken?: string }>(url);
    return { messages: (data.messages ?? []).reverse(), nextPageToken: data.nextPageToken };
  }

  async getNewMessages(spaceName: string, afterTime: string): Promise<Message[]> {
    const filter = encodeURIComponent(`createTime > "${afterTime}"`);
    const url    = `https://chat.googleapis.com/v1/${spaceName}/messages?pageSize=50&filter=${filter}&orderBy=createTime asc`;
    const data   = await this.get<{ messages?: Message[] }>(url);
    return data.messages ?? [];
  }

  async sendMessage(spaceName: string, text: string): Promise<Message> {
    return this.post<Message>(`https://chat.googleapis.com/v1/${spaceName}/messages`, { text });
  }

  async getUserDisplayName(userResourceName: string): Promise<string> {
    if (this._userNameCache.has(userResourceName)) {
      return this._userNameCache.get(userResourceName)!;
    }
    const userId = userResourceName.replace(/^(people|users)\//, "");
    try {
      const p = await this.get<{ names?: Array<{ displayName?: string }> }>(
        `https://people.googleapis.com/v1/people/${userId}?personFields=names`
      );
      const name = p.names?.[0]?.displayName ?? "";
      if (name) this._userNameCache.set(userResourceName, name);
      return name || "Direct Message";
    } catch {
      return "Direct Message";
    }
  }

  async getDmDisplayName(spaceName: string): Promise<string | null> {
    try {
      const [membersData, myRes] = await Promise.all([
        this.get<{ memberships?: Array<{ member?: { name?: string; type?: string } }> }>(
          `https://chat.googleapis.com/v1/${spaceName}/members?pageSize=20`
        ),
        this.get<{ resourceName?: string }>("https://people.googleapis.com/v1/people/me?personFields=names").catch(() => ({})),
      ]);
      const myId = (myRes as { resourceName?: string }).resourceName?.replace(/^(people|users)\//, "");
      const other = (membersData.memberships ?? []).find(m =>
        m.member?.type === "HUMAN" && m.member?.name &&
        (!myId || m.member.name.replace("users/", "") !== myId)
      );
      if (!other?.member?.name) return "Direct Message";
      return this.getUserDisplayName(other.member.name);
    } catch { return null; }
  }

  async getProfile(): Promise<UserProfile> {
    return this.get<UserProfile>("https://people.googleapis.com/v1/people/me?personFields=names,photos");
  }
}

// ─── Helper ───────────────────────────────────────────────────────────────────
function fmtTime(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toLocaleDateString([], { month: "short", day: "numeric" }) + " " +
    d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function spaceIcon(space: Space): string {
  const t = space.spaceType ?? space.type ?? "";
  if (t === "DIRECT_MESSAGE") return "user";
  if (t === "GROUP_CHAT")     return "users";
  return "hash";
}

function initials(name: string): string {
  return name.split(" ").map(w => w[0]).join("").slice(0, 2).toUpperCase();
}

function avatarColor(name: string): string {
  const colors = ["#4285F4","#EA4335","#FBBC04","#34A853","#9C27B0","#FF5722","#009688","#2196F3"];
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) & 0xfffffff;
  return colors[h % colors.length];
}

// ─── Main Chat View ───────────────────────────────────────────────────────────
class GoogleChatView extends ItemView {
  plugin: GoogleChatPlugin;

  private spaces: Space[] = [];
  private activeSpace: Space | null = null;
  private messages: Message[] = [];
  private myDisplayName = "";
  private pollTimer: number | null = null;

  // DOM refs
  private spaceListEl!: HTMLElement;
  private messagesEl!: HTMLElement;
  private inputEl!: HTMLTextAreaElement;
  private headerTitleEl!: HTMLElement;
  private sendBtn!: HTMLButtonElement;

  constructor(leaf: WorkspaceLeaf, plugin: GoogleChatPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType()    { return VIEW_CHAT; }
  getDisplayText() { return "Google Chat"; }
  getIcon()        { return "message-square"; }

  async onOpen() {
    this.build();
    if (this.plugin.api.isAuthed()) await this.loadSpaces();
    else this.showSignIn();
  }

  private build() {
    const root = this.containerEl.children[1] as HTMLElement;
    root.empty();
    root.addClass("gc-root");

    // ── Sidebar ──────────────────────────────────────────────────────────────
    const sidebar = root.createEl("div", { cls: "gc-sidebar" });

    const sideHeader = sidebar.createEl("div", { cls: "gc-side-header" });
    sideHeader.createEl("span", { cls: "gc-side-title", text: "Google Chat" });
    const settingsBtn = sideHeader.createEl("button", { cls: "gc-icon-btn", attr: { title: "Settings" } });
    setIcon(settingsBtn, "settings");
    settingsBtn.addEventListener("click", () => {
      (this.app as App & { setting?: { open(): void; openTabById(id: string): void } })
        .setting?.openTabById(this.plugin.manifest.id);
    });

    const searchBox = sidebar.createEl("div", { cls: "gc-search-box" });
    const searchIcon = searchBox.createEl("span", { cls: "gc-search-icon" });
    setIcon(searchIcon, "search");
    const searchInput = searchBox.createEl("input", {
      cls: "gc-search-input",
      attr: { placeholder: "Search spaces…", type: "text" },
    });
    searchInput.addEventListener("input", () => this.filterSpaces(searchInput.value));

    this.spaceListEl = sidebar.createEl("div", { cls: "gc-space-list" });

    // ── Main panel ───────────────────────────────────────────────────────────
    const main = root.createEl("div", { cls: "gc-main" });

    // Header
    const header = main.createEl("div", { cls: "gc-header" });
    const headerLeft = header.createEl("div", { cls: "gc-header-left" });
    const headerIconEl = headerLeft.createEl("span", { cls: "gc-header-icon" });
    setIcon(headerIconEl, "hash");
    this.headerTitleEl = headerLeft.createEl("span", { cls: "gc-header-title", text: "Select a space" });

    const headerRight = header.createEl("div", { cls: "gc-header-right" });
    const refreshBtn = headerRight.createEl("button", { cls: "gc-icon-btn", attr: { title: "Refresh" } });
    setIcon(refreshBtn, "refresh-cw");
    refreshBtn.addEventListener("click", () => { if (this.activeSpace) this.loadMessages(this.activeSpace); });

    // Messages area
    this.messagesEl = main.createEl("div", { cls: "gc-messages" });

    // Input area
    const inputArea = main.createEl("div", { cls: "gc-input-area" });
    const inputWrap  = inputArea.createEl("div", { cls: "gc-input-wrap" });
    this.inputEl = inputWrap.createEl("textarea", {
      cls: "gc-input",
      attr: { placeholder: "Message…", rows: "1" },
    });
    this.inputEl.addEventListener("input", () => {
      this.inputEl.style.height = "auto";
      this.inputEl.style.height = Math.min(this.inputEl.scrollHeight, 120) + "px";
      this.sendBtn.disabled = !this.inputEl.value.trim();
    });
    this.inputEl.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); this.send(); }
    });

    this.sendBtn = inputWrap.createEl("button", { cls: "gc-send-btn", attr: { disabled: "true", title: "Send (Enter)" } });
    setIcon(this.sendBtn, "send");
    this.sendBtn.addEventListener("click", () => this.send());
  }

  private showSignIn() {
    this.messagesEl.empty();
    const empty = this.messagesEl.createEl("div", { cls: "gc-empty" });
    setIcon(empty.createEl("div", { cls: "gc-empty-icon" }), "message-square");
    empty.createEl("div", { cls: "gc-empty-title", text: "Sign in to Google Chat" });
    empty.createEl("div", { cls: "gc-empty-sub", text: "Go to Settings → Google Chat to connect your account." });
    const btn = empty.createEl("button", { cls: "gc-cta-btn", text: "Open Settings" });
    btn.addEventListener("click", () => {
      (this.app as App & { setting?: { open(): void; openTabById(id: string): void } })
        .setting?.openTabById(this.plugin.manifest.id);
    });
  }

  async loadSpaces() {
    this.spaceListEl.empty();
    this.spaceListEl.createEl("div", { cls: "gc-loading", text: "Loading spaces…" });
    try {
      this.spaces = await this.plugin.api.listSpaces();
      this.renderSpaceList(this.spaces);
      // Restore last active space
      if (this.plugin.settings.activeSpaceName) {
        const last = this.spaces.find(s => s.name === this.plugin.settings.activeSpaceName);
        if (last) this.selectSpace(last);
      }
      // Resolve real names for DMs
      const dms = this.spaces.filter(s => (s.spaceType ?? s.type) === "DIRECT_MESSAGE" && !s.displayName);
      if (dms.length) {
        await Promise.all(dms.map(async (space) => {
          const name = await this.plugin.api.getDmDisplayName(space.name);
          if (name) space.displayName = name;
        }));
        this.renderSpaceList(this.spaces);
      }
    } catch (e) {
      this.spaceListEl.empty();
      this.spaceListEl.createEl("div", { cls: "gc-error-msg", text: String(e) });
    }
  }

  private renderSpaceList(spaces: Space[]) {
    this.spaceListEl.empty();

    const rooms = spaces.filter(s => (s.spaceType ?? s.type) === "SPACE" || (s.spaceType ?? s.type) === "ROOM");
    const dms   = spaces.filter(s => (s.spaceType ?? s.type) === "DIRECT_MESSAGE");
    const groups = spaces.filter(s => (s.spaceType ?? s.type) === "GROUP_CHAT");

    if (rooms.length)  this.renderSpaceGroup("Spaces", rooms);
    if (groups.length) this.renderSpaceGroup("Group chats", groups);
    if (dms.length)    this.renderSpaceGroup("Direct messages", dms);
    if (!spaces.length) this.spaceListEl.createEl("div", { cls: "gc-empty-spaces", text: "No spaces found." });
  }

  private renderSpaceGroup(label: string, spaces: Space[]) {
    this.spaceListEl.createEl("div", { cls: "gc-group-label", text: label });
    for (const space of spaces) {
      const row = this.spaceListEl.createEl("div", {
        cls: `gc-space-row ${space.name === this.activeSpace?.name ? "gc-space-active" : ""}`,
        attr: { "data-name": space.name },
      });
      const iconEl = row.createEl("span", { cls: "gc-space-icon" });
      setIcon(iconEl, spaceIcon(space));
      row.createEl("span", { cls: "gc-space-name", text: space.displayName || "Direct Message" });
      row.addEventListener("click", () => this.selectSpace(space));
    }
  }

  private filterSpaces(q: string) {
    const filtered = q.trim()
      ? this.spaces.filter(s => (s.displayName || "").toLowerCase().includes(q.toLowerCase()))
      : this.spaces;
    this.renderSpaceList(filtered);
  }

  private async selectSpace(space: Space) {
    this.activeSpace = space;
    this.plugin.settings.activeSpaceName = space.name;
    await this.plugin.saveSettings();

    // Update sidebar active state
    this.spaceListEl.querySelectorAll(".gc-space-row").forEach(el => {
      el.toggleClass("gc-space-active", el.getAttribute("data-name") === space.name);
    });

    // Update header
    this.headerTitleEl.textContent = space.displayName || "Direct Message";

    this.stopPoll();
    await this.loadMessages(space);
    this.startPoll(space);
  }

  private async resolveSenderNames(msgs: Message[]) {
    const unique = [...new Set(msgs.map(m => m.sender?.name).filter(Boolean))] as string[];
    await Promise.all(unique.map(async (name) => {
      const display = await this.plugin.api.getUserDisplayName(name);
      msgs.filter(m => m.sender?.name === name).forEach(m => { m.sender.displayName = display; });
    }));
  }

  private async loadMessages(space: Space) {
    this.messagesEl.empty();
    this.messagesEl.createEl("div", { cls: "gc-loading", text: "Loading messages…" });
    try {
      const { messages } = await this.plugin.api.getMessages(space.name);
      this.messages = messages;
      await this.resolveSenderNames(this.messages);
      this.renderMessages();
    } catch (e) {
      this.messagesEl.empty();
      this.messagesEl.createEl("div", { cls: "gc-error-msg", text: String(e) });
    }
  }

  private renderMessages() {
    this.messagesEl.empty();
    if (!this.messages.length) {
      this.messagesEl.createEl("div", { cls: "gc-empty-messages", text: "No messages yet." });
      return;
    }

    let lastSender = "";
    let lastDate   = "";

    for (const msg of this.messages) {
      const msgDate = new Date(msg.createTime).toDateString();
      if (msgDate !== lastDate) {
        this.messagesEl.createEl("div", { cls: "gc-date-divider",
          text: new Date(msg.createTime).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" }) });
        lastDate   = msgDate;
        lastSender = "";
      }

      const sender   = msg.sender?.displayName ?? "Unknown";
      const grouped  = sender === lastSender;
      lastSender     = sender;

      const row = this.messagesEl.createEl("div", { cls: `gc-msg-row ${grouped ? "gc-msg-grouped" : ""}` });

      if (!grouped) {
        const av = row.createEl("div", { cls: "gc-avatar" });
        av.style.background = avatarColor(sender);
        av.textContent      = initials(sender);
      } else {
        row.createEl("div", { cls: "gc-avatar-spacer" });
      }

      const bubble = row.createEl("div", { cls: "gc-bubble" });
      if (!grouped) {
        const meta = bubble.createEl("div", { cls: "gc-msg-meta" });
        meta.createEl("span", { cls: "gc-msg-sender", text: sender });
        meta.createEl("span", { cls: "gc-msg-time",   text: fmtTime(msg.createTime) });
      }

      const text = msg.text ?? msg.formattedText ?? "";
      const body = bubble.createEl("div", { cls: "gc-msg-body" });
      // Render basic markdown-ish formatting
      body.innerHTML = text
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>")
        .replace(/\*(.*?)\*/g, "<em>$1</em>")
        .replace(/`(.*?)`/g, "<code>$1</code>")
        .replace(/\n/g, "<br>");
    }

    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }

  private appendNewMessages(newMsgs: Message[]) {
    if (!newMsgs.length) return;
    this.messages.push(...newMsgs);

    const wasAtBottom = this.messagesEl.scrollHeight - this.messagesEl.scrollTop - this.messagesEl.clientHeight < 80;

    for (const msg of newMsgs) {
      const sender  = msg.sender?.displayName ?? "Unknown";
      const row     = this.messagesEl.createEl("div", { cls: "gc-msg-row gc-msg-new" });
      const av      = row.createEl("div", { cls: "gc-avatar" });
      av.style.background = avatarColor(sender);
      av.textContent      = initials(sender);
      const bubble  = row.createEl("div", { cls: "gc-bubble" });
      const meta    = bubble.createEl("div", { cls: "gc-msg-meta" });
      meta.createEl("span", { cls: "gc-msg-sender", text: sender });
      meta.createEl("span", { cls: "gc-msg-time",   text: fmtTime(msg.createTime) });
      const text = msg.text ?? msg.formattedText ?? "";
      bubble.createEl("div", { cls: "gc-msg-body" }).innerHTML = text
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>")
        .replace(/\*(.*?)\*/g, "<em>$1</em>")
        .replace(/`(.*?)`/g, "<code>$1</code>")
        .replace(/\n/g, "<br>");
    }

    if (wasAtBottom) this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }

  private async send() {
    const text = this.inputEl.value.trim();
    if (!text || !this.activeSpace) return;

    this.inputEl.value = "";
    this.inputEl.style.height = "auto";
    this.sendBtn.disabled = true;

    try {
      const msg = await this.plugin.api.sendMessage(this.activeSpace.name, text);
      this.appendNewMessages([msg]);
    } catch (e) {
      new Notice(`Failed to send: ${e}`);
      this.inputEl.value = text;
      this.sendBtn.disabled = false;
    }
  }

  private startPoll(space: Space) {
    this.pollTimer = window.setInterval(async () => {
      if (!this.messages.length) return;
      const last = this.messages[this.messages.length - 1].createTime;
      try {
        const fresh = await this.plugin.api.getNewMessages(space.name, last);
        this.appendNewMessages(fresh);
      } catch { /* silent poll failure */ }
    }, POLL_MS);
  }

  private stopPoll() {
    if (this.pollTimer !== null) { clearInterval(this.pollTimer); this.pollTimer = null; }
  }

  async refresh() {
    await this.loadSpaces();
  }

  async onClose() {
    this.stopPoll();
  }
}

// ─── Auth code modal ──────────────────────────────────────────────────────────
class AuthWebviewModal extends Modal {
  private authUrl: string;
  private onCode: (code: string) => void;

  constructor(app: App, authUrl: string, onCode: (code: string) => void) {
    super(app);
    this.authUrl = authUrl;
    this.onCode  = onCode;
    this.modalEl.addClass("gc-auth-modal");
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("div", { cls: "gc-auth-header", text: "Sign in with Google" });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const wv = document.createElement("webview") as any;
    wv.setAttribute("src", this.authUrl);
    wv.setAttribute("partition", "persist:gc-auth");
    wv.style.width  = "100%";
    wv.style.height = "520px";
    wv.style.border = "none";
    contentEl.appendChild(wv);

    // Intercept navigation to http://localhost?code=...
    wv.addEventListener("did-navigate", (e: { url: string }) => {
      this.handleRedirect(e.url);
    });
    wv.addEventListener("will-navigate", (e: { url: string }) => {
      this.handleRedirect(e.url);
    });
    wv.addEventListener("did-fail-load", (e: any) => {
      if (e.validatedURL && e.validatedURL.startsWith("http://localhost")) {
        this.handleRedirect(e.validatedURL);
      }
    });
    wv.addEventListener("did-navigate-in-page", (e: { url: string }) => {
      this.handleRedirect(e.url);
    });
  }

  private handleRedirect(url: string) {
    if (!url.startsWith("http://localhost")) return;
    try {
      const params = new URL(url).searchParams;
      const code   = params.get("code");
      if (code) { this.close(); this.onCode(code); }
    } catch { /* ignore */ }
  }

  onClose() { this.contentEl.empty(); }
}

// ─── Settings tab ─────────────────────────────────────────────────────────────
class GChatSettingsTab extends PluginSettingTab {
  plugin: GoogleChatPlugin;

  constructor(app: App, plugin: GoogleChatPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Google Chat" });

    containerEl.createEl("p", {
      cls: "gc-settings-note",
      text: "Create a project in Google Cloud Console, enable the Google Chat API and People API, create OAuth 2.0 credentials (Desktop app type), and paste the Client ID and Secret below.",
    });

    new Setting(containerEl).setName("Client ID").addText(t =>
      t.setPlaceholder("123…apps.googleusercontent.com")
        .setValue(this.plugin.settings.clientId)
        .onChange(async v => { this.plugin.settings.clientId = v.trim(); await this.plugin.saveSettings(); }));

    new Setting(containerEl).setName("Client Secret").addText(t => {
      t.inputEl.type = "password";
      t.setPlaceholder("GOCSPX-…")
        .setValue(this.plugin.settings.clientSecret)
        .onChange(async v => { this.plugin.settings.clientSecret = v.trim(); await this.plugin.saveSettings(); });
    });

    if (this.plugin.settings.accessToken) {
      new Setting(containerEl)
        .setName("Status")
        .setDesc("✓ Connected to Google Chat")
        .addButton(b => b.setButtonText("Sign out").onClick(async () => {
          this.plugin.settings.accessToken  = "";
          this.plugin.settings.refreshToken = "";
          this.plugin.settings.tokenExpiry  = 0;
          await this.plugin.saveSettings();
          this.display();
          new Notice("Signed out.");
        }));
    } else {
      new Setting(containerEl)
        .setName("Sign in")
        .setDesc("Opens Google in your browser. Sign in and paste the code back here.")
        .addButton(b => b.setButtonText("Sign in with Google").setCta().onClick(async () => {
          if (!this.plugin.settings.clientId || !this.plugin.settings.clientSecret) {
            new Notice("Enter Client ID and Secret first."); return;
          }
          const url = this.plugin.api.authUrl();
          new AuthWebviewModal(this.app, url, async (code) => {
            try {
              await this.plugin.api.exchangeCode(code);
              new Notice("Connected to Google Chat!");
              this.display();
              this.plugin.refreshView();
            } catch (e) {
              new Notice(`Auth failed: ${e}`, 8000);
            }
          }).open();
        }));
    }

    new Setting(containerEl)
      .setName("Open in")
      .setDesc("Where the Google Chat panel opens.")
      .addDropdown(d => d
        .addOption("right", "Right sidebar")
        .addOption("left", "Left sidebar")
        .addOption("tab", "New tab")
        .setValue(this.plugin.settings.openIn)
        .onChange(async v => {
          this.plugin.settings.openIn = v as GChatSettings["openIn"];
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Reload plugin")
      .setDesc("Disable and re-enable to apply changes.")
      .addButton(b => b.setButtonText("Reload").onClick(async () => {
        b.setButtonText("Reloading…").setDisabled(true);
        // @ts-ignore
        await this.app.plugins.disablePlugin(this.plugin.manifest.id);
        // @ts-ignore
        await this.app.plugins.enablePlugin(this.plugin.manifest.id);
      }));
  }
}

// ─── Main plugin ──────────────────────────────────────────────────────────────
export default class GoogleChatPlugin extends Plugin {
  settings: GChatSettings = DEFAULT_SETTINGS;
  api!: GoogleChatAPI;

  async onload() {
    await this.loadSettings();
    this.api = new GoogleChatAPI(this);

    this.registerView(VIEW_CHAT, leaf => new GoogleChatView(leaf, this));

    this.addRibbonIcon("message-square", "Google Chat", () => this.openChat());
    this.addCommand({ id: "open-google-chat", name: "Open Google Chat", callback: () => this.openChat() });
    this.addSettingTab(new GChatSettingsTab(this.app, this));
  }

  async openChat() {
    const { workspace } = this.app;
    const existing = workspace.getLeavesOfType(VIEW_CHAT);
    if (existing.length) { workspace.revealLeaf(existing[0]); return; }
    let leaf;
    switch (this.settings.openIn) {
      case "left":     leaf = workspace.getLeftLeaf(true) ?? workspace.getLeaf(true); break;
      case "tab":      leaf = workspace.getLeaf(true); break;
      case "floating": leaf = workspace.getLeaf(true); break;
      default:         leaf = workspace.getRightLeaf(false) ?? workspace.getLeaf(false);
    }
    await leaf.setViewState({ type: VIEW_CHAT, active: true });
    workspace.revealLeaf(leaf);
  }

  async refreshView() {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_CHAT);
    for (const leaf of leaves) await (leaf.view as unknown as GoogleChatView).refresh();
  }

  async loadSettings() { this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData()); }
  async saveSettings() { await this.saveData(this.settings); }
}
