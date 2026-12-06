/**
 * dsh-persona — Client half.
 *
 * Registers two surfaces on the Harness Web UI:
 *   - `conversation.input.left`  a read-only status chip: who is mounted,
 *   - `main` + `sidebar.panellist` the persona hub (login / cards / editor /
 *     preview / drafts). There is no settings-section copy: this page is the
 *     single entry point.
 *
 * The global mount lives on the login page. The composer chip opens a quick
 * panel that can also mount characters for the current conversation only, or
 * several at once for a group chat.
 */
window.__ModuleLoader__.load({
  id: 'dsh-persona',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const API = '/api/dsh/persona';
    const ACTION_HEADER = 'x-dsh-persona-action';
    const PANEL_ID = 'persona';

    // ---------------------------------------------------------------------
    // Shared module store
    // ---------------------------------------------------------------------

    const listeners = new Set();
    let snapshot = {
      sessionId: null,
      data: null,
      loading: false,
      error: null,
      busy: null,
      toast: null,
      scanned: null,
      tab: 'cards',
      quickOpen: false,
      quickTab: 'mount',
      // The conversation the composer chip / quick panel belong to, and the
      // last known mount of each conversation. Kept apart from `data` because
      // the persona page polls the global state (no conversation) and would
      // otherwise erase both.
      chatSessionId: null,
      conversations: {},
      // Composer chips currently on screen: the portrait overlay only shows
      // while a conversation is open.
      chips: 0,
      portraitHidden: (() => {
        try { return window.localStorage?.getItem('dsh-persona:portrait-hidden') === '1'; } catch { return false; }
      })(),
    };
    let inflight = null;
    /** @type {Map<string, any>} composer actions handed to the chip, per conversation */
    const composerActions = new Map();
    let layoutApi = null;
    let clientCtx = null;

    function emit() {
      for (const listener of listeners) listener();
    }

    function subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }

    function getSnapshot() {
      return snapshot;
    }

    function patch(next) {
      snapshot = { ...snapshot, ...next };
      emit();
    }

    /** Remember a conversation's mount from any state payload that carries one. */
    function rememberConversation(data) {
      const conversation = data?.conversation;
      if (conversation === null || conversation === undefined || typeof conversation.sessionId !== 'string') return {};
      return { conversations: { ...snapshot.conversations, [conversation.sessionId]: conversation } };
    }

    function useStore() {
      return React.useSyncExternalStore(subscribe, getSnapshot);
    }

    /**
     * Show a transient line in the page header.
     * @param {string} message
     * @param {'success'|'error'|'info'} [kind]
     */
    function toast(message, kind = 'success') {
      patch({ toast: { message, at: Date.now(), kind } });
      setTimeout(() => {
        if (snapshot.toast?.message === message) patch({ toast: null });
      }, kind === 'error' ? 6000 : 3000);
    }

    /** Failure toast: same line, red and with a longer dwell. */
    function toastError(message) {
      toast(message, 'error');
    }

    /** Open the compact mount/unmount panel anchored above the composer. */
    function openQuick(sessionId, tab) {
      patch({ quickOpen: true, quickTab: tab ?? 'mount' });
      void loadState(sessionId ?? null);
    }

    /** Close the compact mount/unmount panel. */
    function closeQuick() {
      patch({ quickOpen: false, error: null });
    }

    function stateUrl(sessionId) {
      return sessionId === null || sessionId === undefined
        ? `${API}/state`
        : `${API}/state?sessionId=${encodeURIComponent(sessionId)}`;
    }

    async function loadState(sessionId) {
      if (inflight !== null) {
        try { await inflight; } catch { /* reported below */ }
      }
      patch({
        loading: true,
        error: null,
        sessionId: sessionId ?? null,
        ...(typeof sessionId === 'string' ? { chatSessionId: sessionId } : {}),
      });
      inflight = (async () => {
        const response = await fetch(stateUrl(sessionId), { cache: 'no-store', credentials: 'same-origin' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (data?.ok !== true) throw new Error(data?.error ?? 'state-load-failed');
        patch({ data, loading: false, error: null, ...rememberConversation(data) });
        return data;
      })();
      try {
        return await inflight;
      } catch (error) {
        patch({ loading: false, error: String(error?.message ?? error) });
        return null;
      } finally {
        inflight = null;
      }
    }

    async function act(action, extra) {
      patch({ busy: action, error: null });
      try {
        const response = await fetch(`${API}/action`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', [ACTION_HEADER]: '1' },
          body: JSON.stringify({ action, sessionId: snapshot.chatSessionId ?? undefined, ...(extra ?? {}) }),
        });
        const data = await response.json();
        if (!response.ok || data?.ok !== true) throw new Error(data?.message ?? data?.error ?? `HTTP ${response.status}`);
        patch({ data, busy: null, error: null, ...rememberConversation(data) });
        return data;
      } catch (error) {
        patch({ busy: null, error: String(error?.message ?? error) });
        return null;
      }
    }

    /**
     * Upload character-card files as raw bytes: the Host sniffs PNG metadata,
     * JSON, Markdown and plain text. With `login: true` the imported card is
     * mounted immediately.
     * @param {File[]} files
     * @param {{ login?: boolean, signal?: AbortSignal,
     *   onProgress?: (done: number, total: number, name: string) => void }} [options]
     * @returns {Promise<Array<Record<string, any>>>} imported summaries.
     */
    async function uploadCardFiles(files, options) {
      const results = [];
      for (let index = 0; index < files.length; index += 1) {
        if (options?.signal?.aborted === true) throw new Error('已取消导入');
        const file = files[index];
        options?.onProgress?.(index, files.length, file.name);
        const query = `filename=${encodeURIComponent(file.name)}${options?.login === true ? '&login=1' : ''}`;
        let password = null;
        let data = null;
        let response = null;
        // A password-protected archive asks for its password (up to three tries).
        for (let attempt = 0; attempt < 4; attempt += 1) {
          response = await fetch(`${API}/import-file?${query}`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              [ACTION_HEADER]: '1',
              'content-type': 'application/octet-stream',
              ...(password === null ? {} : { 'x-dsh-persona-password': encodeURIComponent(password) }),
            },
            signal: options?.signal,
            body: file,
          });
          data = await response.json();
          const locked = data?.error === 'zip-password-required' || data?.error === 'zip-password-wrong';
          if (!locked || attempt === 3) break;
          const answer = window.prompt(`${data.error === 'zip-password-wrong' ? '密码不对，请重新输入' : '这个压缩包有密码'}：${file.name}`, '');
          if (answer === null || answer.length === 0) throw new Error('没有输入压缩包密码，已跳过');
          password = answer;
        }
        if (data?.error === 'pdf-scanned') {
          patch({ scanned: { filename: file.name, message: data.message, pages: Array.isArray(data.pages) ? data.pages : [] } });
        }
        if (!response.ok || data?.ok !== true) {
          throw new Error(data?.message ?? data?.error ?? `HTTP ${response.status}`);
        }
        patch({ data, busy: null, error: null });
        if (data.aiSplit) {
          results.push({
            aiSplit: true,
            count: Array.isArray(data.aiSplit.drafts) ? data.aiSplit.drafts.length : 0,
            names: Array.isArray(data.aiSplit.drafts) ? data.aiSplit.drafts.map((draft) => draft.name) : [],
          });
        } else if (Array.isArray(data.importedMany)) {
          results.push(...data.importedMany);
        } else {
          if (typeof data.aiWarning === 'string') toastError(`AI 整理失败，已普通导入：${data.aiWarning}`);
          const imported = data.imported ?? null;
          results.push(imported === null ? null : { ...imported, enrichment: data.enrichment ?? null });
          if (data.enrichment?.ok === true) {
            toast(`已联网补全：${Array.isArray(data.enrichment.added) ? data.enrichment.added.length : 0} 个分节、${data.enrichment.loreAdded ?? 0} 条设定`);
          }
        }
      }
      return results;
    }

    // ---------------------------------------------------------------------
    // Styling helpers
    // ---------------------------------------------------------------------

    const COLORS = {
      text: 'var(--dsw-alias-label-primary, #1f2329)',
      muted: 'var(--dsw-alias-label-secondary, #6b7280)',
      faint: 'var(--dsw-alias-label-tertiary, #9aa0a6)',
      border: 'var(--dsw-alias-border-l1, rgba(127,127,127,0.18))',
      borderStrong: 'var(--dsw-alias-border-l2, rgba(127,127,127,0.32))',
      surface: 'var(--dsw-alias-bg-overlay, #ffffff)',
      layer: 'var(--dsw-alias-bg-layer-1, #ffffff)',
      layer2: 'var(--dsw-alias-bg-layer-2, #f5f6f7)',
      accent: 'var(--dsw-alias-brand-primary, #4d6bfe)',
      danger: 'var(--dsw-alias-state-error-primary, #d92d20)',
      success: 'var(--dsw-alias-state-success-primary, #12b76a)',
      warn: 'var(--dsw-alias-state-warn-primary, #f79009)',
    };

    const font = '13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';

    const EVENT_LABELS = {
      login: '挂载',
      logout: '卸载',
      'card-create': '新建卡片',
      'card-save': '保存卡片',
      'card-delete': '删除卡片',
      'card-import': '导入卡片',
      'draft-promote': '草稿入库',
      'config-save': '保存设置',
    };

    function initials(name) {
      const text = String(name ?? '').trim();
      if (text.length === 0) return '人';
      return text.slice(0, 1).toUpperCase();
    }

    function avatarCircle(name, size, avatar = '') {
      if (typeof avatar === 'string' && avatar.startsWith('img:')) {
        return h('img', {
          src: `${API}/image?id=${encodeURIComponent(avatar.slice(4))}`,
          alt: '',
          style: {
            width: size,
            height: size,
            borderRadius: '50%',
            objectFit: 'cover',
            border: `1px solid ${COLORS.border}`,
            flex: '0 0 auto',
          },
        });
      }
      return h('span', {
        style: {
          width: size,
          height: size,
          borderRadius: '50%',
          background: 'var(--dsw-alias-bg-layer-2, #eef0f3)',
          border: `1px solid ${COLORS.border}`,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: Math.max(11, Math.round(size * 0.4)),
          fontWeight: 600,
          color: COLORS.muted,
          flex: '0 0 auto',
        },
      }, initials(name));
    }

    function buttonStyle(kind) {
      const base = {
        font,
        borderRadius: 6,
        border: `1px solid ${COLORS.borderStrong}`,
        background: 'transparent',
        color: COLORS.text,
        padding: '4px 10px',
        cursor: 'pointer',
        lineHeight: 1.4,
        // Short CJK labels must never break one character per line in a
        // narrow tile or panel.
        whiteSpace: 'nowrap',
        flexShrink: 0,
      };
      if (kind === 'primary') {
        return { ...base, background: COLORS.accent, borderColor: COLORS.accent, color: '#fff' };
      }
      if (kind === 'ghost') {
        return { ...base, border: '1px solid transparent', color: COLORS.muted };
      }
      if (kind === 'danger') {
        return { ...base, color: COLORS.danger, borderColor: COLORS.danger };
      }
      return base;
    }

    function smallLabel(text, color) {
      return h('span', {
        style: {
          font,
          fontSize: 11,
          color: color ?? COLORS.muted,
          border: `1px solid ${COLORS.border}`,
          borderRadius: 999,
          padding: '1px 7px',
          whiteSpace: 'nowrap',
        },
      }, text);
    }

    function errorBox(message) {
      return h('div', {
        style: {
          padding: '8px 10px',
          borderRadius: 6,
          background: 'rgba(217,45,32,0.08)',
          color: COLORS.danger,
          font,
          fontSize: 12,
        },
      }, message);
    }

    function toastLine(state) {
      if (state.toast === null || state.toast === undefined) return null;
      const kind = state.toast.kind ?? 'success';
      const color = kind === 'error' ? COLORS.danger : kind === 'info' ? COLORS.muted : COLORS.success;
      return h('span', { style: { font, fontSize: 12, color } }, state.toast.message);
    }

    /** @type {Set<string>} cards whose avatar crop was already attempted in this page load */
    const cropAttempted = new Set();

    /**
     * Crop and upload pending split avatars.
     * @param {() => boolean} [stillWanted] stops early when the page unmounts.
     * @returns {Promise<number>} how many avatars were saved.
     */
    async function cropPendingAvatars(stillWanted = () => true) {
      let crops = [];
      try {
        const response = await fetch(`${API}/avatar-crops`, { cache: 'no-store', credentials: 'same-origin' });
        const data = await response.json();
        crops = Array.isArray(data?.crops) ? data.crops : [];
      } catch {
        return 0;
      }
      let done = 0;
      for (const item of crops) {
        if (!stillWanted()) break;
        if (cropAttempted.has(item.cardId)) continue;
        cropAttempted.add(item.cardId);
        try {
          const blob = await cropImage(`${API}/image?id=${encodeURIComponent(item.imageId)}`, item.crop, 256);
          if (blob === null) continue;
          const response = await fetch(`${API}/avatar?id=${encodeURIComponent(item.cardId)}`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'image/png', [ACTION_HEADER]: '1' },
            body: blob,
          });
          if (response.ok) done += 1;
        } catch {
          /* an avatar is optional: leave the initials circle */
        }
      }
      return done;
    }

    /**
     * Draw one square region of an image into a PNG.
     * @param {string} url same-origin image URL.
     * @param {{ x: number, y: number, size: number }} crop pixel square.
     * @param {number} target output edge in pixels.
     * @returns {Promise<Blob|null>}
     */
    async function cropImage(url, crop, target) {
      const image = new Image();
      image.decoding = 'async';
      image.src = url;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('image load timeout')), 15000);
        image.onload = () => { clearTimeout(timer); resolve(); };
        image.onerror = () => { clearTimeout(timer); reject(new Error('image load failed')); };
        if (image.complete && image.naturalWidth > 0) { clearTimeout(timer); resolve(); }
      });
      const canvas = document.createElement('canvas');
      const edge = Math.max(32, Math.min(target, crop.size));
      canvas.width = edge;
      canvas.height = edge;
      const context = canvas.getContext('2d');
      if (context === null || context === undefined) return null;
      context.imageSmoothingQuality = 'high';
      context.drawImage(image, crop.x, crop.y, crop.size, crop.size, 0, 0, edge, edge);
      return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob ?? null), 'image/png'));
    }

    /**
     * Trigger a same-origin card download through the Host export route.
     * @param {{ id: string, name?: string }} card
     * @param {'markdown'|'json'|'png'|'share'} [format] Markdown card, SillyTavern V2 JSON, SillyTavern PNG, or share package.
     */
    function downloadCard(card, format = 'markdown') {
      const ext = format === 'share' ? 'persona.json' : format === 'json' ? 'json' : format === 'png' ? 'png' : 'md';
      const link = document.createElement('a');
      link.href = `${API}/export?id=${encodeURIComponent(card.id)}&format=${format}`;
      link.download = `${String(card.name ?? card.id).replace(/[\\/:*?"<>|]/g, '_')}.${ext}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
    }

    // ---------------------------------------------------------------------
    // Composer status chip (read-only)
    // ---------------------------------------------------------------------

    function PersonaStatusChip(props) {
      const state = useStore();
      const sessionId = props?.sessionId ?? null;
      if (typeof sessionId === 'string' && props?.inputActions && typeof props.inputActions.setDraft === 'function') {
        composerActions.set(sessionId, props.inputActions);
      }

      React.useEffect(() => {
        if (typeof sessionId === 'string') void loadState(sessionId);
      }, [sessionId]);

      React.useEffect(() => {
        patch({ chips: snapshot.chips + 1 });
        return () => patch({ chips: Math.max(0, snapshot.chips - 1) });
      }, []);

      // Other windows can mount a different persona at any time; keep the chip
      // eventually consistent without a page reload.
      React.useEffect(() => {
        if (typeof sessionId !== 'string') return undefined;
        const timer = setInterval(() => {
          if (document.visibilityState === 'visible') void loadState(sessionId);
        }, 15000);
        return () => clearInterval(timer);
      }, [sessionId]);

      const data = state.data;
      const inherited = data?.inherited !== false;
      const conversation = typeof sessionId === 'string' ? state.conversations[sessionId] ?? null : null;
      const members = conversation !== null
        ? conversation.members
        : (data?.global?.members ?? (data?.login ? [data.login] : []));
      const login = members[0] ?? null;
      const scopeNote = conversation?.override === true ? '（仅此对话）' : '';
      const label = inherited === false
        ? '不继承'
        : members.length === 0
          ? (conversation?.muted === true ? '此对话无人格' : '未挂载')
          : members.length === 1 ? login.name : `群聊 · ${members.length} 人`;
      const title = inherited === false
        ? '子会话不继承人格（点击可快速挂载/卸载）'
        : members.length === 0
          ? '当前未挂载人格 — 点击快速挂载'
          : `当前挂载${scopeNote}：${members.map((member) => member.name).join('、')} — 点击切换`;

      return h('button', {
        type: 'button',
        title,
        'aria-label': title,
        onClick: () => openQuick(sessionId),
        style: {
          font,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          maxWidth: 300,
          padding: '3px 8px',
          borderRadius: 999,
          border: `1px solid ${COLORS.border}`,
          background: 'transparent',
          color: login === null ? COLORS.muted : COLORS.text,
          cursor: 'pointer',
          userSelect: 'none',
          opacity: state.loading && data === null ? 0.6 : 1,
        },
      },
      avatarCircle(inherited === false ? '禁' : login?.name ?? '空', 18,
        inherited === false ? '' : (conversation?.portraits?.[0]?.image ?? login?.avatar ?? '')),
      h('span', {
        style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12, minWidth: 0, maxWidth: 140 },
      }, label),
      storyBadge(conversation?.story ?? null, sessionId));
    }

    /**
     * Relationship facts beside the chip: affection, mood, place, and a
     * warning when the last reply broke character (opens the story tab).
     */
    function storyBadge(story, sessionId) {
      if (story === null || story === undefined) return null;
      const parts = [];
      if (Number.isFinite(story.affection)) parts.push(`♥${story.affection}`);
      if (story.mood) parts.push(story.mood);
      if (story.location) parts.push(story.location);
      const title = [
        Number.isFinite(story.affection) ? `好感 ${story.affection}/100` : '',
        Number.isFinite(story.trust) ? `信任 ${story.trust}/100` : '',
        story.mood ? `心情：${story.mood}` : '',
        story.location ? `地点：${story.location}` : '',
        story.ooc ? `上一条回复可能出戏（${story.ooc.reason}），点开可让角色重写` : '',
      ].filter(Boolean).join(' · ');
      if (parts.length === 0 && !story.ooc) return null;
      return h('span', {
        title,
        'data-persona-story': '1',
        role: 'button',
        onClick: (event) => {
          event.stopPropagation();
          openQuick(sessionId, 'story');
        },
        style: { display: 'inline-flex', gap: 4, alignItems: 'center', fontSize: 11, color: COLORS.muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 140, flex: '0 1 auto' },
      },
      story.ooc ? h('span', { style: { color: COLORS.warn, fontWeight: 600 } }, '⚠出戏') : null,
      parts.length > 0 ? h('span', null, parts.join(' · ')) : null);
    }

    /** Open a conversation in the workspace, when the host exposes that. */
    function openSession(sessionId) {
      const workspace = clientCtx?.get?.('uiWorkspace') ?? null;
      if (workspace !== null && typeof workspace.openSession === 'function') {
        try {
          workspace.openSession(sessionId);
          closeQuick();
          return;
        } catch {
          /* fall through to the hint */
        }
      }
      toast(`在左侧对话列表里打开：${sessionId}`, 'info');
    }

    /**
     * The 「剧情」 tab of the quick panel: plot summary, each member's state and
     * memories, the user's identity in this story, the OOC warning with its
     * one-click rewrite, and the branch line with 「从这里分支」.
     */
    /** 「帮我想一句」: the model drafts the user's next line into the composer. */
    function SuggestReplyRow(props) {
      const { sessionId, live } = props;
      const [hint, setHint] = React.useState('');
      const [pending, setPending] = React.useState(false);
      const run = async () => {
        setPending(true);
        const result = await act('suggestReply', { sessionId, hint });
        setPending(false);
        if (result === null || typeof result.suggestion !== 'string') return;
        const actions = composerActions.get(sessionId);
        if (actions !== undefined) {
          try {
            actions.setDraft(result.suggestion);
            closeQuick();
            toast('已放进输入框，改一改再发');
            return;
          } catch { /* fall through to the clipboard */ }
        }
        try {
          await navigator.clipboard.writeText(result.suggestion);
          toast(`已复制：${result.suggestion.slice(0, 30)}`);
        } catch {
          toast(result.suggestion, 'info');
        }
      };
      return h('div', { 'data-persona-suggest': '', style: { display: 'flex', gap: 6, alignItems: 'center' } },
        h('input', {
          value: hint, maxLength: 200, placeholder: '想不出怎么接？写个方向（可空），如：道歉、转移话题',
          'aria-label': '回复方向', onChange: (event) => setHint(event.target.value),
          style: { ...inputStyle(), fontSize: 12, padding: '4px 8px' },
        }),
        h('button', { type: 'button', disabled: pending || !live, style: buttonStyle(), onClick: () => { void run(); } }, pending ? '想一想…' : '帮我想一句'));
    }

    function StoryTab(props) {
      const { sessionId } = props;
      const [story, setStory] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [pending, setPending] = React.useState(null);
      const [summary, setSummary] = React.useState('');
      const [drafts, setDrafts] = React.useState({});
      const [memoryText, setMemoryText] = React.useState({});
      const [user, setUser] = React.useState({ name: '', persona: '' });

      const adopt = (next) => {
        if (next === null || next === undefined) return;
        setStory(next);
        setSummary(next.summary ?? '');
        setUser({ name: next.user?.name ?? '', persona: next.user?.persona ?? '' });
        setDrafts({});
      };
      const load = React.useCallback(async () => {
        try {
          const response = await fetch(`${API}/story?sessionId=${encodeURIComponent(sessionId)}`, { cache: 'no-store', credentials: 'same-origin' });
          const data = await response.json();
          if (data?.ok === true) adopt(data.story);
          else setError(data?.message ?? data?.error ?? '读取剧情失败');
        } catch (cause) {
          setError(String(cause?.message ?? cause));
        }
      }, [sessionId]);
      React.useEffect(() => { void load(); }, [load]);

      const run = (action, extra, message) => {
        setPending(action);
        setError(null);
        void act(action, { sessionId, ...(extra ?? {}) }).then((result) => {
          setPending(null);
          if (result === null) {
            setError(getSnapshot().error ?? '操作失败');
            return;
          }
          if (result.story) adopt(result.story);
          if (message) toast(typeof message === 'function' ? message(result) : message);
        });
      };

      if (story === null) return h('div', { style: { fontSize: 12, color: COLORS.muted } }, error ?? '读取剧情中…');
      const busy = pending !== null;
      const section = (title, ...children) => h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 8, borderTop: `1px solid ${COLORS.border}` } },
        h('div', { style: { fontSize: 12, fontWeight: 600, color: COLORS.text } }, title), ...children);
      const small = { ...buttonStyle('ghost'), fontSize: 12, padding: '2px 8px' };
      const draftFor = (member) => ({
        affection: member.state?.affection ?? 50,
        trust: member.state?.trust ?? 50,
        mood: member.state?.mood ?? '',
        location: member.state?.location ?? '',
        scene: member.state?.scene ?? '',
        ...(drafts[member.id] ?? {}),
      });
      const setDraft = (id, key, value) => setDrafts((current) => ({ ...current, [id]: { ...(current[id] ?? {}), [key]: value } }));
      const slider = (member, key, label) => {
        const value = draftFor(member)[key];
        return h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 } },
          h('span', { style: { width: 30, color: COLORS.muted } }, label),
          h('input', {
            type: 'range', min: 0, max: 100, value, 'aria-label': `${member.name}的${label}`,
            onChange: (event) => setDraft(member.id, key, Number(event.target.value)),
            style: { flex: '1 1 auto' },
          }),
          h('span', { style: { width: 26, textAlign: 'right' } }, String(value)));
      };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        story.ooc
          ? h('div', { style: { padding: '8px 10px', borderRadius: 6, background: 'rgba(247,144,9,0.1)', fontSize: 12, display: 'flex', flexDirection: 'column', gap: 6 } },
            h('span', null, `${story.ooc.rewriting ? `已请角色重写上一条回复（${story.ooc.reason}）。` : `上一条回复可能出戏：${story.ooc.reason}。`}${story.ooc.judgedBy === 'model' ? '（模型判定）' : ''}`),
            h('div', { style: { display: 'flex', gap: 6 } },
              story.ooc.rewriting ? null : h('button', { type: 'button', disabled: busy || !story.live, style: buttonStyle('primary'), onClick: () => run('rewriteOoc', null, '已请角色按人设重写') }, '按角色重写'),
              h('button', { type: 'button', disabled: busy, style: small, onClick: () => run('dismissOoc') }, '忽略')))
          : null,

        h(SuggestReplyRow, { sessionId, live: story.live }),

        story.proactive
          ? h('div', { 'data-persona-proactive': '', style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
            h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
              h('input', {
                type: 'checkbox', checked: story.proactive.enabled, disabled: busy, 'aria-label': '角色主动找你',
                onChange: (event) => run('setProactive', { enabled: event.target.checked }, event.target.checked ? '开启了：角色会主动找你' : '已关闭主动消息'),
              }),
              h('span', { style: { fontWeight: 600 } }, '角色主动找你'),
              h('span', { style: { color: COLORS.muted } }, '：我'),
              h('select', {
                value: String(story.proactive.minutes), disabled: busy, 'aria-label': '多久没说话',
                onChange: (event) => run('setProactive', { minutes: Number(event.target.value) }),
                style: { ...inputStyle(), width: 'auto', padding: '1px 4px', fontSize: 12 },
              }, ...[5, 15, 30, 60, 120, 240, 480].concat([5, 15, 30, 60, 120, 240, 480].includes(story.proactive.minutes) ? [] : [story.proactive.minutes])
                .map((minutes) => h('option', { key: minutes, value: String(minutes) }, minutes < 60 ? `${minutes} 分钟` : `${minutes / 60} 小时`))),
              h('span', { style: { color: COLORS.muted } }, '没说话时')),
            story.proactive.enabled
              ? h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, color: COLORS.muted } },
                h('input', { type: 'checkbox', checked: story.proactive.quiet, disabled: busy, onChange: (event) => run('setProactive', { quiet: event.target.checked }) }),
                '夜里（23:00–8:00）不打扰 · 每次沉默最多一条，每天最多 3 条；dsh 需要开着')
              : null)
          : null,

        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h('span', { style: { flex: '1 1 auto', fontSize: 12, fontWeight: 600 } }, '前情提要'),
            h('button', {
              type: 'button', disabled: busy || !story.live, style: small,
              title: story.config.storyKeeper ? `每 ${story.config.storyEvery} 轮自动整理一次` : '自动整理已关闭',
              onClick: () => run('keepStory', null, (result) => `剧情已整理${result.memoriesAdded > 0 ? `，新记住 ${result.memoriesAdded} 件事` : ''}${result.proposalsAdded > 0 ? `，有 ${result.proposalsAdded} 条成长建议待确认` : ''}`),
            }, pending === 'keepStory' ? '整理中…' : '现在整理')),
          h('textarea', {
            value: summary, rows: 3, maxLength: 2000, 'aria-label': '前情提要',
            placeholder: story.config.storyKeeper ? `聊几轮后自动生成（每 ${story.config.storyEvery} 轮），也可以自己写` : '自己写一段前情提要',
            onChange: (event) => setSummary(event.target.value),
            style: { ...inputStyle(), fontSize: 12, resize: 'vertical' },
          }),
          summary !== (story.summary ?? '')
            ? h('div', null, h('button', { type: 'button', disabled: busy, style: buttonStyle('primary'), onClick: () => run('setStory', { summary }, '前情提要已保存') }, '保存提要'))
            : null),

        ...story.members.map((member) => {
          const draft = draftFor(member);
          const dirty = drafts[member.id] !== undefined;
          return section(`${member.name}${member.stateLabel ? ` · ${member.stateLabel}` : ''}`,
            slider(member, 'affection', '好感'),
            slider(member, 'trust', '信任'),
            h('div', { style: { display: 'flex', gap: 6 } },
              h('input', { value: draft.mood, placeholder: '心情', 'aria-label': `${member.name}的心情`, maxLength: 40, onChange: (event) => setDraft(member.id, 'mood', event.target.value), style: { ...inputStyle(), fontSize: 12 } }),
              h('input', { value: draft.location, placeholder: '地点', 'aria-label': `${member.name}所在地点`, maxLength: 60, onChange: (event) => setDraft(member.id, 'location', event.target.value), style: { ...inputStyle(), fontSize: 12 } })),
            member.situations.length > 0
              ? h('select', {
                value: draft.scene, 'aria-label': `${member.name}的情境`,
                onChange: (event) => setDraft(member.id, 'scene', event.target.value),
                style: { ...inputStyle(), fontSize: 12 },
              }, h('option', { value: '' }, '情境：自动'), ...member.situations.map((title) => h('option', { key: title, value: title }, `情境：${title}`)))
              : null,
            dirty
              ? h('div', null, h('button', { type: 'button', disabled: busy, style: buttonStyle('primary'), onClick: () => run('setStory', { states: { [member.id]: draft } }, `${member.name}的状态已保存`) }, '保存状态'))
              : null,
            ...member.proposals.map((proposal) => h('div', {
              key: proposal.id,
              style: { display: 'flex', flexDirection: 'column', gap: 4, padding: '6px 8px', borderRadius: 6, background: 'rgba(77,107,254,0.08)', fontSize: 12 },
            },
            h('span', null, `成长建议：${proposal.text}`),
            proposal.reason ? h('span', { style: { color: COLORS.muted } }, `依据：${proposal.reason}`) : null,
            h('div', { style: { display: 'flex', gap: 6 } },
              h('button', { type: 'button', disabled: busy, style: buttonStyle('primary'), title: '写进人设（旧版本留在时间线里，可恢复）', onClick: () => run('resolveGrowth', { cardId: member.id, proposalId: proposal.id, accept: true }, `${member.name}的人设更新了`) }, '采纳'),
              h('button', { type: 'button', disabled: busy, style: small, onClick: () => run('resolveGrowth', { cardId: member.id, proposalId: proposal.id, accept: false }) }, '驳回')))),
            h('div', { style: { fontSize: 11, color: COLORS.muted } }, member.memories.length > 0 ? `记得的事（${member.memories.length}）` : '还没有记忆；聊几轮会自动记住，也可以手动添加'),
            ...member.memories.slice().reverse().slice(0, 30).map((item) => h('div', { key: item.id, style: { display: 'flex', gap: 4, alignItems: 'flex-start', fontSize: 12 } },
              h('span', { style: { flex: '1 1 auto' } }, `${item.pinned ? '📌 ' : ''}${item.text}`),
              h('button', { type: 'button', disabled: busy, style: small, title: item.pinned ? '取消置顶' : '置顶：永远带上，不被淘汰', onClick: () => run('editMemory', { cardId: member.id, memoryId: item.id, pinned: !item.pinned }) }, item.pinned ? '取消置顶' : '置顶'),
              h('button', { type: 'button', disabled: busy, style: small, title: '忘掉这件事', onClick: () => run('editMemory', { cardId: member.id, memoryId: item.id, remove: true }) }, '忘掉'))),
            h('div', { style: { display: 'flex', gap: 6 } },
              h('input', {
                value: memoryText[member.id] ?? '', placeholder: '让角色记住一件事', 'aria-label': `让${member.name}记住`, maxLength: 300,
                onChange: (event) => setMemoryText((current) => ({ ...current, [member.id]: event.target.value })),
                style: { ...inputStyle(), fontSize: 12 },
              }),
              h('button', {
                type: 'button', disabled: busy || !(memoryText[member.id] ?? '').trim(), style: buttonStyle(),
                onClick: () => {
                  run('addMemory', { cardId: member.id, text: memoryText[member.id] }, '记住了');
                  setMemoryText((current) => ({ ...current, [member.id]: '' }));
                },
              }, '记住')));
        }),

        section('你在这段剧情里',
          h('input', { value: user.name, placeholder: '名字（留空用全局设置）', 'aria-label': '此剧情中你的名字', maxLength: 40, onChange: (event) => setUser({ ...user, name: event.target.value }), style: { ...inputStyle(), fontSize: 12 } }),
          h('textarea', { value: user.persona, rows: 2, placeholder: '这段剧情里你的身份（留空用全局设置）', 'aria-label': '此剧情中你的身份', maxLength: 2000, onChange: (event) => setUser({ ...user, persona: event.target.value }), style: { ...inputStyle(), fontSize: 12, resize: 'vertical' } }),
          story.user.titles.length > 0
            ? h('div', { style: { display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' } },
              h('span', { style: { fontSize: 11, color: COLORS.muted } }, '剧情中获得：'),
              ...story.user.titles.map((title) => h('button', {
                key: title, type: 'button', disabled: busy, title: '点一下去掉这个头衔',
                style: { ...small, border: `1px solid ${COLORS.border}`, borderRadius: 999 },
                onClick: () => run('setStory', { user: { titles: story.user.titles.filter((other) => other !== title) } }),
              }, `${title} ×`)))
            : null,
          user.name !== (story.user.name ?? '') || user.persona !== (story.user.persona ?? '')
            ? h('div', null, h('button', { type: 'button', disabled: busy, style: buttonStyle('primary'), onClick: () => run('setStory', { user }, '已保存你在这段剧情里的身份') }, '保存身份'))
            : null),

        section('剧情线',
          story.parent
            ? h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 12 } },
              h('span', { style: { flex: '1 1 auto', color: COLORS.muted } }, `从上一条线第 ${story.forkedFrom?.replies ?? '?'} 轮分出${story.parent.summary ? `：${story.parent.summary}` : ''}`),
              h('button', { type: 'button', style: small, onClick: () => openSession(story.parent.sessionId) }, '打开'))
            : null,
          ...story.children.map((child) => h('div', { key: child.sessionId, style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 12 } },
            h('span', { style: { flex: '1 1 auto' } }, `分支（第 ${child.forkedAt ?? '?'} 轮）${child.summary ? `：${child.summary}` : ''}`),
            h('button', { type: 'button', style: small, onClick: () => openSession(child.sessionId) }, '打开'))),
          story.snapshots.length === 0
            ? h('div', { style: { fontSize: 11, color: COLORS.faint } }, '每轮结束会留一个回溯点；从回溯点分支会开一个新对话，剧情状态回到那时。')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, maxHeight: 160, overflowY: 'auto' } },
              ...story.snapshots.slice(0, 20).map((point) => h('div', { key: point.seq, style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 12 } },
                h('span', { style: { flex: '1 1 auto', color: COLORS.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, `第 ${point.replies} 轮${point.summary ? ` · ${point.summary}` : ''}`),
                h('button', {
                  type: 'button', disabled: busy, style: small, title: '开一个新对话，从这一轮之后重新演',
                  onClick: () => run('branchStory', { atSeq: point.seq }, (result) => {
                    if (result.branchSessionId) setTimeout(() => openSession(result.branchSessionId), 0);
                    return '已分支：新对话从这一轮接着演';
                  }),
                }, '从这里分支'))))),

        error !== null ? errorBox(error) : null);
    }

    // ---------------------------------------------------------------------
    // Quick mount/unmount panel (opened from the composer chip)
    // ---------------------------------------------------------------------

    /**
     * 立绘: the mounted characters' current expressions, floating above the
     * composer while a conversation is open. Never blocks clicks except on its
     * own hide/show control.
     */
    function PortraitOverlay() {
      const state = useStore();
      const sessionId = state.chatSessionId;
      const conversation = typeof sessionId === 'string' ? state.conversations[sessionId] ?? null : null;
      const portraits = Array.isArray(conversation?.portraits) ? conversation.portraits.slice(0, 3) : [];
      const visible = state.chips > 0 && portraits.length > 0;
      React.useEffect(() => {
        if (!visible || state.portraitHidden || typeof sessionId !== 'string') return undefined;
        const timer = setInterval(() => {
          if (document.visibilityState === 'visible' && !snapshot.loading) void loadState(sessionId);
        }, 8000);
        return () => clearInterval(timer);
      }, [visible, state.portraitHidden, sessionId]);
      if (!visible) return null;
      const setHidden = (hidden) => {
        try { window.localStorage?.setItem('dsh-persona:portrait-hidden', hidden ? '1' : '0'); } catch { /* private mode */ }
        patch({ portraitHidden: hidden });
      };
      const wrap = { position: 'fixed', right: 24, bottom: 120, zIndex: 30, pointerEvents: 'none', display: 'flex', alignItems: 'flex-end', gap: 8 };
      if (state.portraitHidden) {
        return h('div', { style: wrap },
          h('button', { type: 'button', 'data-persona-portrait-show': '', style: { ...buttonStyle(), pointerEvents: 'auto', background: COLORS.surface, fontSize: 12 }, onClick: () => setHidden(false) }, '显示立绘'));
      }
      const width = portraits.length === 1 ? 170 : 120;
      return h('div', { style: wrap, 'data-persona-portraits': '' },
        ...portraits.map((portrait) => h('figure', {
          key: portrait.cardId,
          style: { margin: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 },
        },
        h('img', {
          src: `${API}/image?id=${encodeURIComponent(String(portrait.image).replace(/^img:/, ''))}`,
          alt: `${portrait.name}（${portrait.label}）`,
          title: `${portrait.name} · ${portrait.label}`,
          style: {
            width, maxHeight: 280, objectFit: 'contain', borderRadius: 10,
            filter: 'drop-shadow(0 4px 12px rgba(0,0,0,0.18))', transition: 'opacity 0.25s',
          },
        }),
        h('figcaption', { style: { font, fontSize: 11, color: COLORS.muted, background: COLORS.surface, borderRadius: 999, padding: '1px 8px', border: `1px solid ${COLORS.border}` } },
          portraits.length > 1 ? `${portrait.name.split(/[（(]/u)[0]} · ${portrait.label}` : portrait.label))),
        h('button', {
          type: 'button',
          title: '隐藏立绘',
          'aria-label': '隐藏立绘',
          onClick: () => setHidden(true),
          style: { ...buttonStyle(), pointerEvents: 'auto', alignSelf: 'flex-start', padding: '0 6px', background: COLORS.surface, fontSize: 12 },
        }, '×'));
    }

    // ---------------------------------------------------------------------
    // Read aloud with each character's own voice (Web Speech API)
    // ---------------------------------------------------------------------

    const VOICE_KEY = 'dsh-persona:voices';
    const speechApi = () => (typeof window !== 'undefined' && window.speechSynthesis && typeof window.SpeechSynthesisUtterance === 'function'
      ? window.speechSynthesis : null);

    /** Per-device voice settings: `{ prefs: {dialogue, narrator}, cards: {cardId: {voice, rate, pitch}} }`. */
    function loadVoiceSettings() {
      try {
        const raw = JSON.parse(window.localStorage?.getItem(VOICE_KEY) ?? '{}');
        return { prefs: { dialogue: raw?.prefs?.dialogue !== false, narrator: String(raw?.prefs?.narrator ?? '') }, cards: raw?.cards && typeof raw.cards === 'object' ? raw.cards : {} };
      } catch {
        return { prefs: { dialogue: true, narrator: '' }, cards: {} };
      }
    }

    function saveVoiceSettings(next) {
      try { window.localStorage?.setItem(VOICE_KEY, JSON.stringify(next)); } catch { /* private mode */ }
    }

    /** Installed voices, Chinese first; re-rendered when the browser finishes loading them. */
    function useVoices() {
      const api = speechApi();
      const [voices, setVoices] = React.useState(() => (api ? api.getVoices() : []));
      React.useEffect(() => {
        if (!api) return undefined;
        const update = () => setVoices(api.getVoices());
        update();
        api.addEventListener?.('voiceschanged', update);
        return () => api.removeEventListener?.('voiceschanged', update);
      }, []);
      return [...voices].sort((a, b) => Number(/^zh/i.test(b.lang)) - Number(/^zh/i.test(a.lang)) || a.name.localeCompare(b.name));
    }

    /** Split long text at sentence ends: some engines stop on very long utterances. */
    function speechChunks(text) {
      const parts = String(text ?? '').match(/[^。！？!?…\n]+[。！？!?…]*|\n/gu) ?? [];
      const chunks = [];
      let buffer = '';
      for (const part of parts) {
        if (part === '\n') continue;
        if ((buffer + part).length > 120 && buffer.length > 0) {
          chunks.push(buffer);
          buffer = '';
        }
        buffer += part;
      }
      if (buffer.trim().length > 0) chunks.push(buffer);
      return chunks;
    }

    /**
     * Speak plan segments one after another, each with its speaker's voice.
     * @param {Array<{ cardId: string|null, text: string }>} segments
     * @param {() => void} onEnd called once, when done or cancelled.
     */
    function speakSegments(segments, onEnd) {
      const api = speechApi();
      if (!api) {
        onEnd();
        return;
      }
      api.cancel();
      const settings = loadVoiceSettings();
      const voices = api.getVoices();
      const queue = [];
      for (const segment of segments) {
        const own = segment.cardId === null ? null : settings.cards[segment.cardId] ?? null;
        const voiceName = own?.voice || settings.prefs.narrator;
        const voice = voices.find((item) => item.voiceURI === voiceName || item.name === voiceName) ?? null;
        for (const chunk of speechChunks(segment.text)) {
          const utterance = new window.SpeechSynthesisUtterance(chunk);
          if (voice !== null) utterance.voice = voice;
          utterance.lang = voice?.lang ?? 'zh-CN';
          utterance.rate = Number.isFinite(own?.rate) ? own.rate : 1;
          utterance.pitch = Number.isFinite(own?.pitch) ? own.pitch : 1;
          queue.push(utterance);
        }
      }
      if (queue.length === 0) {
        onEnd();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        onEnd();
      };
      const last = queue.at(-1);
      last.onend = finish;
      for (const utterance of queue) {
        utterance.onerror = finish;
        api.speak(utterance);
      }
    }

    function SpeakerIcon({ active }) {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('path', { d: 'M2.5 6v4h2.6L8.5 13V3L5.1 6z' }),
        active
          ? h('path', { d: 'M11 5.5v5M13 4v8' })
          : h('path', { d: 'M10.8 5.6a3.4 3.4 0 0 1 0 4.8M12.6 3.9a5.8 5.8 0 0 1 0 8.2' }));
    }

    /**
     * Action under each finished assistant reply in a conversation with a
     * mounted persona: read it aloud, each character with its own voice.
     */
    function VoiceAction(props) {
      const state = useStore();
      const { sessionId, messageId } = props ?? {};
      const conversation = typeof sessionId === 'string' ? state.conversations[sessionId] ?? null : null;
      const members = conversation?.members ?? state.data?.global?.members ?? [];
      const speaking = state.speaking?.messageId === messageId && state.speaking?.sessionId === sessionId;
      if (!speechApi() || typeof messageId !== 'string' || members.length === 0) return null;
      const toggle = async () => {
        if (speaking) {
          speechApi()?.cancel();
          patch({ speaking: null });
          return;
        }
        patch({ speaking: { sessionId, messageId } });
        try {
          const dialogue = loadVoiceSettings().prefs.dialogue ? '1' : '0';
          const response = await fetch(`${API}/speech?sessionId=${encodeURIComponent(sessionId)}&messageId=${encodeURIComponent(messageId)}&dialogue=${dialogue}`, { cache: 'no-store', credentials: 'same-origin' });
          const data = await response.json();
          if (data?.ok !== true) throw new Error(data?.message ?? data?.error ?? `HTTP ${response.status}`);
          speakSegments(data.segments, () => {
            if (snapshot.speaking?.messageId === messageId) patch({ speaking: null });
          });
        } catch (caught) {
          patch({ speaking: null });
          toastError(`朗读失败：${String(caught?.message ?? caught)}`);
        }
      };
      const label = speaking ? '停止朗读' : '用角色的声音朗读';
      return h('button', {
        type: 'button',
        title: label,
        'aria-label': label,
        'data-persona-voice': '',
        ...(speaking ? { 'data-action-ongoing': '' } : {}),
        onClick: () => { void toggle(); },
        style: { ...buttonStyle('ghost'), padding: '2px 6px', display: 'inline-flex', alignItems: 'center', color: speaking ? COLORS.accent : COLORS.muted },
      }, h(SpeakerIcon, { active: speaking }));
    }

    /** Per-character voice, rate and pitch (saved on this device). */
    function VoiceFields(props) {
      const { cardId, sample } = props;
      const voices = useVoices();
      const [value, setValue] = React.useState(() => loadVoiceSettings().cards[cardId] ?? { voice: '', rate: 1, pitch: 1 });
      if (!speechApi()) return null;
      const update = (next) => {
        const merged = { ...value, ...next };
        setValue(merged);
        const settings = loadVoiceSettings();
        saveVoiceSettings({ ...settings, cards: { ...settings.cards, [cardId]: merged } });
      };
      return field('朗读声音（保存在这台设备上）', h('div', { 'data-persona-voice-fields': '', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
        h('select', {
          value: value.voice ?? '',
          'aria-label': '朗读声音',
          onChange: (event) => update({ voice: event.target.value }),
          style: { ...inputStyle(), width: 'auto', maxWidth: 260 },
        },
        h('option', { value: '' }, '默认声音'),
        ...voices.map((voice) => h('option', { key: voice.voiceURI, value: voice.voiceURI }, `${voice.name}（${voice.lang}）`))),
        h('label', { style: { font, fontSize: 12, color: COLORS.muted, display: 'flex', gap: 4, alignItems: 'center' } }, '语速',
          h('input', { type: 'range', min: 0.5, max: 2, step: 0.1, value: value.rate ?? 1, 'aria-label': '语速', onChange: (event) => update({ rate: Number(event.target.value) }) })),
        h('label', { style: { font, fontSize: 12, color: COLORS.muted, display: 'flex', gap: 4, alignItems: 'center' } }, '音调',
          h('input', { type: 'range', min: 0, max: 2, step: 0.1, value: value.pitch ?? 1, 'aria-label': '音调', onChange: (event) => update({ pitch: Number(event.target.value) }) })),
        h('button', { type: 'button', style: buttonStyle(), onClick: () => speakSegments([{ cardId, text: sample }], () => {}) }, '试听')));
    }

    /** Settings: read-aloud preferences (this device). */
    function VoiceSettingsBlock() {
      const voices = useVoices();
      const [prefs, setPrefs] = React.useState(() => loadVoiceSettings().prefs);
      const update = (next) => {
        const merged = { ...prefs, ...next };
        setPrefs(merged);
        saveVoiceSettings({ ...loadVoiceSettings(), prefs: merged });
      };
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h('div', { style: { font, fontSize: 13, fontWeight: 600 } }, '朗读'),
        h('div', { style: { font, fontSize: 12, color: COLORS.muted } },
          '挂载了人格的对话里，每条回复下方有一个喇叭：用这个角色的声音读出来，群聊里每个角色各用各的声音。每个角色的声音在卡片编辑器里选；这些设置只保存在这台设备上。'),
        h('label', { style: { font, fontSize: 13, display: 'flex', gap: 8, alignItems: 'center' } },
          h('input', { type: 'checkbox', checked: prefs.dialogue !== false, onChange: (event) => update({ dialogue: event.target.checked }) }),
          '只读台词（有引号时只读引号里的话；括号和星号里的动作描写不读）'),
        h('label', { style: { font, fontSize: 13, display: 'flex', gap: 8, alignItems: 'center' } },
          '旁白 / 未设置角色的声音',
          h('select', { value: prefs.narrator ?? '', 'aria-label': '旁白声音', onChange: (event) => update({ narrator: event.target.value }), style: { ...inputStyle(), width: 'auto', maxWidth: 260 } },
            h('option', { value: '' }, '默认声音'),
            ...voices.map((voice) => h('option', { key: voice.voiceURI, value: voice.voiceURI }, `${voice.name}（${voice.lang}）`)))));
    }

    function QuickMountPanel() {
      const state = useStore();
      const [name, setName] = React.useState('');
      const [error, setError] = React.useState(null);
      const [pending, setPending] = React.useState(false);
      const [scope, setScope] = React.useState('session');

      React.useEffect(() => {
        if (!state.quickOpen) {
          setName('');
          setError(null);
          return undefined;
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') closeQuick();
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
      }, [state.quickOpen]);

      if (!state.quickOpen) return null;
      const data = state.data;
      const conversation = typeof state.chatSessionId === 'string' ? state.conversations[state.chatSessionId] ?? null : null;
      const hasConversation = conversation !== null;
      const activeScope = hasConversation ? scope : 'global';
      const globalMembers = data?.global?.members ?? (data?.login ? [data.login] : []);
      const members = activeScope === 'session'
        ? (conversation?.members ?? [])
        : globalMembers;
      const groupMode = (activeScope === 'session' ? conversation?.groupMode : data?.global?.groupMode) ?? 'natural';
      const cards = Array.isArray(data?.cards) ? data.cards : [];
      const busy = state.busy !== null || pending;
      const memberIds = members.map((member) => member.id);
      const storyTab = hasConversation && state.quickTab === 'story';

      /** Write the member list for the chosen scope. */
      const apply = (ids, mode, message) => {
        setPending(true);
        const request = activeScope === 'session'
          ? act('mountSession', { cardIds: ids, groupMode: mode ?? groupMode })
          : act('setGlobalMembers', { cardIds: ids, groupMode: mode ?? groupMode });
        void request.then((result) => {
          setPending(false);
          if (result !== null) {
            if (message) toast(message);
          } else {
            setError(getSnapshot().error ?? '操作失败');
          }
        });
      };
      const where = activeScope === 'session' ? '（仅此对话）' : '（全局）';
      const mountOnly = (card) => apply([card.id], undefined, `已挂载${where}：${card.name}`);
      const addMember = (card) => {
        if (memberIds.length >= 6) {
          setError('群聊最多 6 个角色');
          return;
        }
        apply([...memberIds, card.id], undefined, `「${card.name}」加入了群聊${where}`);
      };
      const removeMember = (id) => apply(memberIds.filter((member) => member !== id), undefined, null);
      const unmount = () => apply([], undefined, activeScope === 'session' ? '这个对话不再使用人格' : '已卸载全局人格');
      const followGlobal = () => {
        setPending(true);
        void act('followGlobal').then((result) => {
          setPending(false);
          if (result !== null) toast('这个对话改回跟随全局');
          else setError(getSnapshot().error ?? '操作失败');
        });
      };

      const mountByName = () => {
        const value = name.trim();
        if (value.length === 0) {
          setError('先输入人格名');
          return;
        }
        setPending(true);
        void loginInput(value).then((message) => {
          setPending(false);
          if (message !== null) {
            setError(message);
          } else {
            toast(`已挂载（全局）：${getSnapshot().data?.login?.name ?? value}`);
            closeQuick();
          }
        });
      };

      const scopeButton = (key, label) => h('button', {
        type: 'button',
        onClick: () => setScope(key),
        style: {
          ...buttonStyle(activeScope === key ? 'primary' : 'ghost'),
          flex: '1 1 0',
          fontSize: 12,
        },
      }, label);

      return h('div', {
        style: { position: 'fixed', inset: 0, zIndex: 40, pointerEvents: 'auto' },
        onClick: closeQuick,
      },
      h('div', {
        role: 'dialog',
        'aria-label': '快速挂载人格',
        onClick: (event) => event.stopPropagation(),
        style: {
          position: 'absolute',
          left: 24,
          bottom: 110,
          width: storyTab ? 400 : 350,
          maxWidth: 'calc(100vw - 48px)',
          maxHeight: '70vh',
          overflowY: 'auto',
          background: COLORS.surface,
          color: COLORS.text,
          border: `1px solid ${COLORS.border}`,
          borderRadius: 10,
          boxShadow: '0 10px 30px rgba(0,0,0,0.16)',
          padding: 12,
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          font,
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
        hasConversation
          ? h('div', { style: { flex: '1 1 auto', display: 'flex', gap: 4 } },
            h('button', { type: 'button', style: { ...buttonStyle(storyTab ? 'ghost' : 'primary'), fontSize: 12 }, onClick: () => patch({ quickTab: 'mount' }) }, '挂载'),
            h('button', { type: 'button', style: { ...buttonStyle(storyTab ? 'primary' : 'ghost'), fontSize: 12 }, onClick: () => patch({ quickTab: 'story' }) }, '剧情'))
          : h('span', { style: { flex: '1 1 auto', fontSize: 13, fontWeight: 600 } }, '人格'),
        h('button', {
          type: 'button',
          style: { ...buttonStyle('ghost'), fontSize: 16, padding: '0 8px' },
          onClick: closeQuick,
          'aria-label': '关闭',
        }, '×')),

      storyTab
        ? ((conversation?.members ?? []).length === 0
          ? h('div', { style: { fontSize: 12, color: COLORS.muted } }, '这个对话没有挂载人格，挂载后才有剧情状态。')
          : h(StoryTab, { key: conversation.sessionId, sessionId: conversation.sessionId }))
        : null,
      storyTab ? null : h(React.Fragment, null,
      hasConversation
        ? h('div', { style: { display: 'flex', gap: 6 } }, scopeButton('session', '仅此对话'), scopeButton('global', '全局（所有对话）'))
        : null,
      activeScope === 'session' && conversation?.override !== true
        ? h('div', { style: { fontSize: 11, color: COLORS.faint } }, '这个对话目前跟随全局；在这里挂载后只影响这个对话。')
        : null,

      members.length === 0
        ? h('div', { style: { fontSize: 12, color: COLORS.muted } },
          activeScope === 'session' && conversation?.muted === true ? '这个对话不使用人格。' : '当前未挂载人格。')
        : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          ...members.map((member) => h('div', { key: member.id, style: { display: 'flex', alignItems: 'center', gap: 8 } },
            avatarCircle(member.name, 26, member.avatar),
            h('div', { style: { flex: '1 1 auto', minWidth: 0, fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, member.name),
            h('button', {
              type: 'button',
              disabled: busy,
              style: buttonStyle('ghost'),
              title: members.length > 1 ? '移出群聊' : '卸载',
              onClick: () => removeMember(member.id),
            }, members.length > 1 ? '移出' : '卸载'))),
          members.length > 1
            ? field('发言顺序', h('select', {
              value: groupMode,
              disabled: busy,
              onChange: (event) => apply(memberIds, event.target.value, null),
              style: { ...inputStyle(), fontSize: 12 },
            },
            h('option', { value: 'natural' }, '按情境（被点名的先说）'),
            h('option', { value: 'round' }, '轮流发言')))
            : null),

      h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
        activeScope === 'session' && conversation?.override === true
          ? h('button', { type: 'button', disabled: busy, style: { ...buttonStyle('ghost'), fontSize: 12 }, onClick: followGlobal }, '改回跟随全局')
          : null,
        activeScope === 'session' && conversation?.muted !== true
          ? h('button', { type: 'button', disabled: busy, style: { ...buttonStyle('ghost'), fontSize: 12 }, onClick: unmount }, '此对话不用人格')
          : null,
        activeScope === 'global' && members.length > 0
          ? h('button', { type: 'button', disabled: busy, style: { ...buttonStyle('ghost'), fontSize: 12 }, onClick: unmount }, '全部卸载')
          : null),

      h('div', { style: { fontSize: 12, color: COLORS.muted, marginTop: 4 } }, '挂载 / 加入群聊'),
      cards.length === 0
        ? h('div', { style: { fontSize: 12, color: COLORS.faint } }, '还没有卡片；到「人格」页新建或导入。')
        : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 220, overflowY: 'auto' } },
          cards
            .filter((card) => !memberIds.includes(card.id))
            .map((card) => h('div', { key: card.id, style: { display: 'flex', alignItems: 'center', gap: 6 } },
              h('button', {
                type: 'button',
                disabled: busy,
                title: `只挂载「${card.name}」`,
                onClick: () => mountOnly(card),
                style: {
                  ...buttonStyle('ghost'),
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  justifyContent: 'flex-start',
                  padding: '4px 6px',
                  textAlign: 'left',
                  flex: '1 1 auto',
                  minWidth: 0,
                },
              },
              avatarCircle(card.name, 22, card.avatar),
              h('span', { style: { fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, card.name)),
              members.length > 0
                ? h('button', {
                  type: 'button',
                  disabled: busy,
                  title: `让「${card.name}」加入群聊`,
                  onClick: () => addMember(card),
                  style: { ...buttonStyle('ghost'), fontSize: 12, padding: '4px 8px' },
                }, '＋ 群聊')
                : null))),

      h('div', { style: { display: 'flex', gap: 6, marginTop: 4 } },
        h('input', {
          value: name,
          placeholder: '输入人格名回车挂载（全局）；贴长文会新建并挂载',
          onChange: (event) => { setName(event.target.value); setError(null); },
          onKeyDown: (event) => { if (event.key === 'Enter') mountByName(); },
          style: { ...inputStyle(), fontSize: 12 },
        }),
        h('button', { type: 'button', disabled: busy, style: buttonStyle('primary'), onClick: mountByName }, '挂载')),

      error !== null ? errorBox(error) : null),

      h('div', { style: { display: 'flex', justifyContent: 'flex-end' } },
        h('button', {
          type: 'button',
          style: { ...buttonStyle('ghost'), fontSize: 12 },
          onClick: () => {
            closeQuick();
            layoutApi?.selectPanel?.(PANEL_ID);
          },
        }, '打开完整人格页 →'))));
    }

    // ---------------------------------------------------------------------
    // Dedicated login page (sidebar panel)
    // ---------------------------------------------------------------------

    async function loginInput(value) {
      patch({ busy: 'loginInput', error: null });
      try {
        const response = await fetch(`${API}/action`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', [ACTION_HEADER]: '1' },
          body: JSON.stringify({ action: 'loginInput', input: value }),
        });
        const data = await response.json();
        if (!response.ok || data?.ok !== true) {
          patch({ busy: null });
          return data?.message ?? data?.error ?? `HTTP ${response.status}`;
        }
        patch({ data, busy: null, error: null });
        if (data.aiSplit) {
          return { info: `已用 AI 拆出 ${Array.isArray(data.aiSplit.drafts) ? data.aiSplit.drafts.length : 0} 个角色草稿，去「草稿」页选一个挂载` };
        }
        return null;
      } catch (error) {
        patch({ busy: null });
        return String(error?.message ?? error);
      }
    }

    /**
     * Run web enrichment for one card. Returns the raw action payload so the
     * editor can tell "no work recorded" (ask the user) from a real failure.
     * @param {string} cardId
     * @param {string} [work] explicit work title, persisted before enriching.
     */
    async function enrichCardAction(cardId, work, signal) {
      patch({ busy: 'enrichCard', error: null });
      try {
        const response = await fetch(`${API}/action`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', [ACTION_HEADER]: '1' },
          signal,
          body: JSON.stringify({ action: 'enrichCard', cardId, ...(typeof work === 'string' && work.length > 0 ? { work } : {}) }),
        });
        const data = await response.json();
        patch({ busy: null, error: null });
        return data;
      } catch (error) {
        patch({ busy: null, error: String(error?.message ?? error) });
        return { ok: false, error: 'network', message: String(error?.message ?? error) };
      }
    }

    function LoginInput(props) {
      const { cards, submit, onFiles } = props;
      const [text, setText] = React.useState('');
      const [error, setError] = React.useState(null);
      const [pending, setPending] = React.useState(false);
      const fileRef = React.useRef(null);

      const runFiles = (files) => {
        const list = Array.from(files ?? []);
        if (list.length === 0) return;
        setError(null);
        setPending(true);
        void onFiles(list).then((message) => {
          setPending(false);
          if (message !== null && message !== undefined) setError(message);
        });
      };

      const run = () => {
        const value = text.trim();
        if (value.length === 0) {
          setError('先输入人格名，或把人格设定贴进来');
          return;
        }
        setError(null);
        setPending(true);
        void submit(value).then((message) => {
          setPending(false);
          if (message === null) {
            setText('');
            return;
          }
          if (typeof message === 'object') {
            if (typeof message.info === 'string') toast(message.info);
            setText('');
            return;
          }
          setError(message);
        });
      };

      return h('div', {
        style: { display: 'flex', flexDirection: 'column', gap: 8 },
        onDragOver: (event) => event.preventDefault(),
        onDrop: (event) => { event.preventDefault(); runFiles(event.dataTransfer?.files); },
      },
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' } },
          h('span', { style: { font, fontSize: 14, fontWeight: 600 } }, '输入人格'),
          h('span', { style: { font, fontSize: 12, color: COLORS.muted } },
            '输入名字就挂载已有的人格；贴一段人格设定，就当场建卡并挂载。')),
        h('textarea', {
          value: text,
          rows: 8,
          spellCheck: false,
          autoFocus: true,
          placeholder: '祀\n\n——或者把完整的人格设定粘贴在这里。原文会原样生效，不经过整理、不经过草稿。',
          onChange: (event) => {
            setText(event.target.value);
            if (error !== null) setError(null);
          },
          onKeyDown: (event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              run();
            }
          },
          style: {
            font,
            fontSize: 13,
            lineHeight: 1.7,
            color: COLORS.text,
            background: COLORS.layer2,
            border: `1px solid ${COLORS.borderStrong}`,
            borderRadius: 8,
            padding: '10px 12px',
            resize: 'vertical',
            minHeight: 140,
            outline: 'none',
            width: '100%',
            boxSizing: 'border-box',
          },
        }),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('button', {
            type: 'button',
            disabled: pending,
            style: buttonStyle(),
            onClick: () => fileRef.current?.click(),
          }, '选择角色卡文件'),
          h('input', {
            ref: fileRef,
            type: 'file',
            multiple: true,
            style: { display: 'none' },
            onChange: (event) => {
              const files = event.target.files;
              event.target.value = '';
              runFiles(files);
            },
          }),
          h('span', { style: { font, fontSize: 11, color: COLORS.faint } },
            '按内容识别：文本、Markdown、JSON、酒馆卡 PNG、Word、ODT、EPUB、PDF、HTML、RTF、ZIP 包都可以；酒馆角色卡按字段原样导入（开场白、示例对话、设定书都保留），其它格式先由 AI 整理成卡，再挂载。')),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          cards.length > 0
            ? h('span', { style: { font, fontSize: 12, color: COLORS.faint, display: 'inline-flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
              '现有：',
              cards.map((card) => h('button', {
                key: card.id,
                type: 'button',
                onClick: () => { setText(card.name); setError(null); },
                style: { ...buttonStyle('ghost'), fontSize: 12, padding: '1px 6px' },
              }, card.name)))
            : null,
          h('div', { style: { flex: '1 1 auto' } }),
          h('button', {
            type: 'button',
            disabled: pending,
            onClick: run,
            style: buttonStyle('primary'),
          }, pending ? '登录中…' : '登录（Ctrl+Enter）')),
        error !== null ? errorBox(error) : null,
        h('div', { style: { font, fontSize: 11, color: COLORS.faint, lineHeight: 1.7 } },
          '登录 = 输入这个人。登录之后它处于「已挂载」，所有对话都用它说话。',
          '输入与挂载只在登录页发生，任何对话窗口都不提供。'));
    }

    /**
     * One-sentence character creation. The Host expands the idea into a draft
     * card; the editor opens on it so nothing is mounted unreviewed.
     */
    function IdeaCreator(props) {
      const { onCreated, compact } = props;
      const [idea, setIdea] = React.useState('');
      const [pending, setPending] = React.useState(false);
      const run = () => {
        const value = idea.trim();
        if (value.length === 0 || pending) return;
        setPending(true);
        void act('createFromIdea', { idea: value }).then((result) => {
          setPending(false);
          if (result === null) {
            toast(getSnapshot().error ?? '捏人失败', 'error');
            return;
          }
          setIdea('');
          toast(`已捏好「${result.createdName ?? '新角色'}」，先看看再保存`);
          onCreated?.(result.createdDraftId);
        });
      };
      return h('div', {
        style: {
          display: 'flex', gap: 8, alignItems: 'center', flexWrap: compact ? 'nowrap' : 'wrap',
          ...(compact ? {} : { padding: 12, border: `1px solid ${COLORS.border}`, borderRadius: 10, background: COLORS.layer }),
        },
      },
      h('span', { style: { font, fontSize: compact ? 12 : 13, fontWeight: 600, color: compact ? COLORS.muted : COLORS.text, whiteSpace: 'nowrap', flex: '0 0 auto' } }, '一句话捏人'),
      h('input', {
        type: 'text',
        value: idea,
        maxLength: 400,
        disabled: pending,
        placeholder: '比如：嘴硬心软的猫娘咖啡店店长，怕打雷',
        'aria-label': '一句话描述角色',
        onChange: (event) => setIdea(event.target.value),
        onKeyDown: (event) => { if (event.key === 'Enter') run(); },
        style: { ...inputStyle(), flex: '1 1 220px', width: 'auto', minWidth: 0 },
      }),
      h('button', {
        type: 'button',
        disabled: pending || idea.trim().length === 0,
        style: { ...buttonStyle('primary'), whiteSpace: 'nowrap', flex: '0 0 auto' },
        onClick: run,
      }, pending ? '捏人中…' : '捏一个'));
    }

    function LoginHero(props) {
      const { login, loginAt, busy, onLogout, members } = props;
      const others = (Array.isArray(members) ? members : []).filter((member) => member.id !== login?.id);
      if (login === null) {
        return h('div', {
          style: {
            border: `1px dashed ${COLORS.borderStrong}`,
            borderRadius: 10,
            padding: '18px 16px',
            color: COLORS.muted,
            font,
            background: COLORS.layer,
          },
        }, '当前未挂载人格。在下面输入人格名，或把人格设定贴进来。');
      }
      return h('div', {
        style: {
          border: `1px solid ${COLORS.borderStrong}`,
          borderRadius: 10,
          padding: 16,
          display: 'flex',
          alignItems: 'center',
          gap: 14,
          background: COLORS.layer,
        },
      },
      avatarCircle(login.name, 48),
      h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('span', { style: { font, fontSize: 17, fontWeight: 600, color: COLORS.text } }, login.name),
          smallLabel('已挂载', COLORS.success)),
        login.description
          ? h('div', { style: { font, fontSize: 12, color: COLORS.muted, marginTop: 4 } }, login.description)
          : null,
        others.length > 0
          ? h('div', { style: { font, fontSize: 12, color: COLORS.text, marginTop: 4 } },
            `群聊成员：${[login.name, ...others.map((member) => member.name)].join('、')}`)
          : null,
        h('div', { style: { font, fontSize: 11, color: COLORS.faint, marginTop: 4 } },
          loginAt ? `挂载于 ${new Date(loginAt).toLocaleString()}` : '已挂载')),
      h('button', {
        type: 'button',
        disabled: busy,
        style: buttonStyle('ghost'),
        onClick: onLogout,
      }, '卸载'));
    }

    function PersonaPage() {
      const state = useStore();
      const [tab, setTab] = React.useState('login');
      const [editing, setEditing] = React.useState(null);
      const [query, setQuery] = React.useState('');
      const [tagFilter, setTagFilter] = React.useState(null);
      const [sortBy, setSortBy] = React.useState('updated');
      const [configDraft, setConfigDraft] = React.useState(null);
      const [restoreMode, setRestoreMode] = React.useState('copy');
      const [progress, setProgress] = React.useState(null);
      const importAbort = React.useRef(null);
      const [bodyIds, setBodyIds] = React.useState(null);
      const [showAllTags, setShowAllTags] = React.useState(false);
      const searchSeq = React.useRef(0);
      const [selectedCards, setSelectedCards] = React.useState([]);
      const fileInputRef = React.useRef(null);
      const backupInputRef = React.useRef(null);

      React.useEffect(() => {
        void loadState(null);
      }, []);

      // Characters split out of an illustration get a head-and-shoulders avatar
      // cropped from their bounding box. The Host plans the square; the browser
      // decodes and crops (any stored format), then uploads a PNG.
      const draftCount = state.data?.drafts?.length ?? 0;
      const cardCount = state.data?.cards?.length ?? 0;
      React.useEffect(() => {
        let alive = true;
        void cropPendingAvatars(() => alive).then((done) => {
          if (alive && done > 0) void loadState(null);
        });
        return () => { alive = false; };
      }, [draftCount, cardCount]);

      // Multi-window consistency: re-read global state while the page is visible.
      React.useEffect(() => {
        const timer = setInterval(() => {
          if (document.visibilityState === 'visible') void loadState(null);
        }, 5000);
        return () => clearInterval(timer);
      }, []);

      // Full-text search (name/description/tags/正文/lore) runs on the Host;
      // the local filter stays as the immediate first paint.
      React.useEffect(() => {
        const needle = query.trim();
        if (needle.length === 0) {
          setBodyIds(null);
          return undefined;
        }
        const seq = searchSeq.current + 1;
        searchSeq.current = seq;
        const timer = setTimeout(() => {
          void fetch(`${API}/search?q=${encodeURIComponent(needle)}`, { cache: 'no-store', credentials: 'same-origin' })
            .then(async (response) => {
              const data = await response.json();
              if (seq === searchSeq.current && data?.ok === true) setBodyIds(new Set(data.ids ?? []));
            })
            .catch(() => { /* local filter still applies */ });
        }, 200);
        return () => clearTimeout(timer);
      }, [query]);

      const data = state.data;
      const busy = state.busy !== null;
      const login = data?.login ?? null;
      const cards = Array.isArray(data?.cards) ? data.cards : [];
      const drafts = Array.isArray(data?.drafts) ? data.drafts : [];

      const tagList = Array.from(new Set(cards.flatMap((card) => (Array.isArray(card.tags) ? card.tags : [])))).sort();
      const visibleCards = cards
        .filter((card) => {
          if (tagFilter !== null && !(card.tags ?? []).includes(tagFilter)) return false;
          const needle = query.trim().toLowerCase();
          if (needle.length === 0) return true;
          if (bodyIds !== null) return bodyIds.has(card.id);
          const hay = `${card.name} ${card.description ?? ''} ${(card.tags ?? []).join(' ')}`.toLowerCase();
          return hay.includes(needle);
        })
        .sort((left, right) => {
          if (sortBy === 'name') return String(left.name).localeCompare(String(right.name));
          if (sortBy === 'activations') return (right.activations ?? 0) - (left.activations ?? 0);
          return String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? ''));
        });

      const toggleCardSelection = (id) => setSelectedCards((current) => (
        current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
      ));
      const removeSelectedCards = async () => {
        if (selectedCards.length === 0) return;
        if (!window.confirm(`删除选中的 ${selectedCards.length} 张卡？`)) return;
        const result = await act('deleteCards', { cardIds: selectedCards });
        if (result !== null) {
          toast(`已删除 ${result.deleted ?? selectedCards.length} 张卡`);
          setSelectedCards([]);
        }
      };
      const combineSelectedCards = async () => {
        if (selectedCards.length < 2) {
          toastError('至少选两张卡才能组合');
          return;
        }
        const result = await act('combineCards', { cardIds: selectedCards });
        if (result !== null) {
          toast('已生成组合卡，可在卡片列表里查看');
          setSelectedCards([]);
        }
      };
      const promoteAllDrafts = async () => {
        const result = await act('promoteDrafts', {});
        if (result !== null) toast(`已保存 ${result.promoted ?? 0} 张草稿为卡${result.enriching > 0 ? `，正在后台逐张联网补全 ${result.enriching} 张` : ''}`);
      };

      const pageStyle = {
        height: '100%',
        overflowY: 'auto',
        background: COLORS.surface,
        color: COLORS.text,
        font,
      };
      const containerStyle = {
        maxWidth: 940,
        margin: '0 auto',
        padding: '28px 28px 56px',
        paddingTop: 'calc(var(--dsh-frame-top-clearance, 48px) + 20px)',
        display: 'flex',
        flexDirection: 'column',
        gap: 16,
      };

      const tabButton = (id, label) => h('button', {
        key: id,
        type: 'button',
        onClick: () => { setTab(id); setEditing(null); },
        style: {
          font,
          fontSize: 13,
          padding: '5px 2px',
          marginRight: 18,
          border: 'none',
          borderBottom: `2px solid ${tab === id ? COLORS.accent : 'transparent'}`,
          background: 'transparent',
          color: tab === id ? COLORS.text : COLORS.muted,
          cursor: 'pointer',
        },
      }, label);

      const removeCard = (card) => {
        const note = card.id === login?.id ? '（当前挂载中，会先卸载）' : '';
        if (!window.confirm(`删除人格卡「${card.name}」${note}？此操作不可恢复。`)) return;
        void act('deleteCard', { cardId: card.id }).then((result) => {
          if (result !== null) toast(`已删除「${card.name}」`);
        });
      };

      const importFileList = async (files) => {
        if (!Array.isArray(files) || files.length === 0) return;
        const controller = new AbortController();
        importAbort.current = controller;
        setProgress({ label: files[0]?.name ?? '', done: 0, total: files.length });
        try {
          const results = await uploadCardFiles(files, {
            signal: controller.signal,
            onProgress: (done, total, name) => setProgress({ label: name, done, total }),
          });
          const splits = results.filter((item) => item?.aiSplit === true);
          if (splits.length > 0) {
            const total = splits.reduce((sum, item) => sum + (item.count ?? 0), 0);
            toast(`检测到多角色卡，已用 AI 拆出 ${total} 个角色草稿`);
            setTab('drafts');
            return;
          }
          const normalized = results.filter((item) => item?.aiNormalized === true).length;
          const enriched = results.filter((item) => item?.enrichment?.ok === true).length;
          toast(normalized > 0
            ? `已用 AI 整理并导入 ${results.length} 个文件${enriched > 0 ? `（联网补全 ${enriched} 张）` : ''}`
            : `已导入 ${results.length} 个文件`);
          setTab('cards');
        } catch (error) {
          if (controller.signal.aborted) toast('已取消导入', 'info');
          else toastError(`导入失败：${String(error?.message ?? error)}`);
        } finally {
          importAbort.current = null;
          setProgress(null);
        }
      };

      const onFilesPicked = async (event) => {
        const files = Array.from(event.target.files ?? []);
        event.target.value = '';
        await importFileList(files);
      };

      const onDropFiles = async (event) => {
        event.preventDefault();
        const files = Array.from(event.dataTransfer?.files ?? []);
        await importFileList(files);
      };

      const downloadBackup = () => {
        const link = document.createElement('a');
        link.href = `${API}/backup`;
        link.download = `dsh-persona-backup-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(link);
        link.click();
        link.remove();
      };

      const onBackupPicked = async (event) => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        try {
          const parsed = JSON.parse(await file.text());
          const items = Array.isArray(parsed?.cards)
            ? parsed.cards
              .filter((card) => card !== null && typeof card === 'object' && typeof card.text === 'string')
              .map((card) => ({ filename: String(card.filename ?? 'backup.md'), text: card.text }))
            : [];
          if (items.length === 0) {
            toastError('备份里没有可导入的卡片');
            return;
          }
          const result = await act('importCards', { items, onConflict: restoreMode });
          if (result !== null) {
            const replaced = Array.isArray(result.imported) ? result.imported.filter((item) => item.replaced === true).length : 0;
            const skipped = Array.isArray(result.skipped) ? result.skipped.length : 0;
            toast(`已从备份导入 ${Array.isArray(result.imported) ? result.imported.length : 0} 张`
              + `${replaced > 0 ? `（覆盖 ${replaced}）` : ''}${skipped > 0 ? `（跳过 ${skipped}）` : ''}`);
            setTab('cards');
          } else {
            toastError(getSnapshot().error ?? '恢复失败');
          }
        } catch (error) {
          toastError(`备份解析失败：${String(error?.message ?? error)}`);
        }
      };

      const CONFIG_DEFAULTS = {
        maxRenderedChars: 12000, inheritToSubagents: false, audit: true, enrichFromWeb: true,
        userName: '', userPersona: '', loreScanDepth: 3,
      };
      const configValue = configDraft ?? data?.config ?? CONFIG_DEFAULTS;
      const savedConfig = data?.config ?? CONFIG_DEFAULTS;
      const configDirty = ['maxRenderedChars', 'inheritToSubagents', 'audit', 'enrichFromWeb', 'userName', 'userPersona', 'loreScanDepth']
        .some((key) => String(configValue[key]) !== String(savedConfig[key]));

      const saveConfig = () => {
        void act('saveConfig', {
          config: {
            maxRenderedChars: Number(configValue.maxRenderedChars) || 12000,
            inheritToSubagents: configValue.inheritToSubagents === true,
            audit: configValue.audit !== false,
            enrichFromWeb: configValue.enrichFromWeb !== false,
            userName: String(configValue.userName ?? ''),
            userPersona: String(configValue.userPersona ?? ''),
            loreScanDepth: Number.isFinite(Number(configValue.loreScanDepth)) ? Number(configValue.loreScanDepth) : 3,
            memory: configValue.memory !== false,
            storyKeeper: configValue.storyKeeper !== false,
            storyEvery: Number.isFinite(Number(configValue.storyEvery)) ? Number(configValue.storyEvery) : 3,
            oocMode: ['off', 'mark', 'auto'].includes(configValue.oocMode) ? configValue.oocMode : 'mark',
            oocJudge: configValue.oocJudge === 'model' ? 'model' : 'rules',
            growth: configValue.growth !== false,
          },
        }).then((result) => {
          if (result !== null) {
            setConfigDraft(null);
            toast('设置已保存');
          }
        });
      };

      if (editing !== null) {
        return h('div', { style: pageStyle },
          h('div', { style: containerStyle },
            h(CardEditor, {
              cardId: editing === '__new__' ? null : editing,
              onClose: (saved) => {
                setEditing(null);
                if (saved === true) void loadState(null);
              },
            })));
      }

      const cardsToolbar = h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
        h('button', { type: 'button', style: buttonStyle('primary'), onClick: () => setEditing('__new__') }, '＋ 新建'),

        h('button', { type: 'button', style: buttonStyle(), onClick: () => fileInputRef.current?.click() }, '导入文件'),
        h('input', {
          ref: fileInputRef,
          type: 'file',
          multiple: true,
          style: { display: 'none' },
          onChange: (event) => { void onFilesPicked(event); },
        }),
        h('input', {
          value: query,
          placeholder: '搜索名字、描述、标签…',
          onChange: (event) => setQuery(event.target.value),
          style: { ...inputStyle(), width: 'auto', flex: '1 1 180px', minWidth: 120 },
        }),
        h('select', {
          value: sortBy,
          onChange: (event) => setSortBy(event.target.value),
          style: { ...inputStyle(), width: 'auto', flex: '0 0 128px' },
        },
        h('option', { value: 'updated' }, '最近修改'),
        h('option', { value: 'name' }, '名字'),
        h('option', { value: 'activations' }, '使用次数')));

      const tagChips = tagList.length === 0 ? null : h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
        h('button', {
          type: 'button',
          onClick: () => setTagFilter(null),
          style: { ...buttonStyle(tagFilter === null ? 'primary' : 'ghost'), fontSize: 11, padding: '1px 8px' },
        }, '全部'),
        (showAllTags ? tagList : tagList.slice(0, 10)).map((tag) => h('button', {
          key: tag,
          type: 'button',
          onClick: () => setTagFilter(tagFilter === tag ? null : tag),
          style: { ...buttonStyle(tagFilter === tag ? 'primary' : 'ghost'), fontSize: 11, padding: '1px 8px' },
        }, tag)),
        tagList.length > 10
          ? h('button', {
            type: 'button',
            onClick: () => setShowAllTags(!showAllTags),
            style: { ...buttonStyle('ghost'), fontSize: 11, padding: '1px 8px' },
          }, showAllTags ? '收起' : `更多 +${tagList.length - 10}`)
          : null);

      return h('div', { style: pageStyle },
        h('div', { style: containerStyle },
          h('div', { style: { display: 'flex', alignItems: 'flex-end', gap: 12, flexWrap: 'wrap' } },
            h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
              h('div', { style: { font, fontSize: 21, fontWeight: 650, letterSpacing: 0.2 } }, '人格'),
              h('div', { style: { font, fontSize: 12, color: COLORS.muted, marginTop: 4 } },
                '登录、卡片、预览、草稿都在这里；对话输入框左边的小标签可以给单个对话换人或开群聊。')),
            state.loading && data === null ? h('span', { style: { font, fontSize: 12, color: COLORS.muted } }, '读取中…') : null,
            toastLine(state)),

          state.scanned !== null && state.scanned !== undefined
            ? h('div', {
              style: {
                border: `1px solid ${COLORS.borderStrong}`,
                borderRadius: 8,
                padding: 10,
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                font,
                fontSize: 12,
                background: COLORS.layer,
              },
            },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
              h('span', { style: { flex: '1 1 auto', fontWeight: 600 } }, `扫描版 PDF：${state.scanned.filename}`),
              h('button', { type: 'button', style: buttonStyle('ghost'), onClick: () => patch({ scanned: null }) }, '关闭')),
            h('div', { style: { color: COLORS.muted } }, state.scanned.message),
            state.scanned.pages.length > 0
              ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                ...state.scanned.pages.map((id, index) => h('a', {
                  key: id,
                  href: `${API}/image?id=${encodeURIComponent(id)}`,
                  target: '_blank',
                  rel: 'noreferrer',
                  download: `${state.scanned.filename}-第${index + 1}页.jpg`,
                  style: { color: COLORS.text },
                }, `第 ${index + 1} 页`)))
              : null)
            : null,

          h('div', {
            style: { display: 'flex', alignItems: 'baseline', borderBottom: `1px solid ${COLORS.border}` },
          },
          tabButton('login', '登录'),
          tabButton('cards', `卡片（${cards.length}）`),
          tabButton('drafts', `草稿（${drafts.length}）`),
          tabButton('worldbooks', '世界书'),
          tabButton('settings', '设置')),

          state.error !== null ? errorBox(`读取失败：${state.error}`) : null,

          progress !== null
            ? h('div', {
              style: {
                display: 'flex',
                gap: 10,
                alignItems: 'center',
                padding: '8px 12px',
                border: `1px solid ${COLORS.border}`,
                borderRadius: 8,
                background: COLORS.layer2,
                font,
                fontSize: 12,
              },
            },
            h('span', { style: { color: COLORS.muted } },
              `正在导入 ${Math.min(progress.done + 1, progress.total)}/${progress.total}：${progress.label}`),
            h('div', { style: { flex: '1 1 auto' } }),
            h('button', {
              type: 'button',
              style: buttonStyle('ghost'),
              onClick: () => importAbort.current?.abort(),
            }, '取消'))
            : null,

          tab === 'login'
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
              h(LoginHero, {
                login,
                members: data?.global?.members ?? [],
                loginAt: data?.loginAt ?? null,
                busy,
                onLogout: () => void act('logout').then((result) => {
                  if (result !== null) toast('已卸载人格');
                }),
              }),
              h(LoginInput, {
                cards,
                submit: (value) => loginInput(value).then((message) => {
                  if (message === null) toast(`已挂载：${getSnapshot().data?.login?.name ?? value}`);
                  return message;
                }),
                onFiles: async (files) => {
                  try {
                    const results = await uploadCardFiles(files, { login: true });
                    const split = results.find((item) => item?.aiSplit === true);
                    if (split !== undefined) {
                      toast(`检测到多角色卡，已用 AI 拆出 ${split.count ?? 0} 个角色草稿；到「草稿」页选一个挂载`);
                      return null;
                    }
                    const first = results.find((item) => item !== null);
                    const enriched = first?.enrichment?.ok === true
                      ? `（联网补全 ${Array.isArray(first.enrichment.added) ? first.enrichment.added.length : 0} 处）`
                      : '';
                    toast(first
                      ? (first.aiNormalized === true ? `AI 已整理并挂载：${first.name}${enriched}` : `已导入并挂载：${first.name}`)
                      : '已导入并挂载');
                    return null;
                  } catch (error) {
                    return String(error?.message ?? error);
                  }
                },
              }),
              h(IdeaCreator, { onCreated: (draftId) => { if (typeof draftId === 'string') setEditing(draftId); } }),
              h('div', {
                style: {
                  paddingTop: 12,
                  borderTop: `1px solid ${COLORS.border}`,
                  font,
                  fontSize: 11,
                  color: COLORS.faint,
                  lineHeight: 1.7,
                },
              },
              '挂载状态保存在 ~/.dsh-persona/state.json，跨会话、跨工作区共用。',
              h('br'),
              '取消挂载：上面的「卸载」会让所有对话回到默认身份。'))
            : null,

          tab === 'cards'
            ? h('div', {
              style: { display: 'flex', flexDirection: 'column', gap: 12 },
              onDragOver: (event) => event.preventDefault(),
              onDrop: (event) => { void onDropFiles(event); },
            },
              cardsToolbar,
              h(IdeaCreator, { compact: true, onCreated: (draftId) => { if (typeof draftId === 'string') setEditing(draftId); } }),
              selectedCards.length > 0
                ? h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                  h('span', { style: { font, fontSize: 11, color: COLORS.muted } }, `已选 ${selectedCards.length} 张`),
                  h('button', { type: 'button', disabled: busy, style: buttonStyle('danger'), onClick: () => { void removeSelectedCards(); } }, '批量删除'),
                  selectedCards.length > 1
                    ? h('button', { type: 'button', disabled: busy, style: buttonStyle('primary'), onClick: () => { void combineSelectedCards(); } }, '生成组合卡')
                    : null,
                  h('button', { type: 'button', style: buttonStyle('ghost'), onClick: () => setSelectedCards([]) }, '清空选择'))
                : null,
              tagChips,
              h('div', { style: { font, fontSize: 11, color: COLORS.faint } },
                '按内容识别格式，不挑扩展名：文本 / Markdown / JSON / 酒馆卡 PNG / Word / ODT / EPUB / PDF / HTML / RTF，甚至整包 ZIP 都能直接拖进来；所有内容都会先用当前默认模型整理。'),
              cards.length === 0
                ? h('div', { style: { padding: 20, textAlign: 'center', color: COLORS.muted, fontSize: 13, border: `1px dashed ${COLORS.border}` } },
                  '还没有人格卡。点「新建」手工写一张，或「导入文件」导入 .md / SillyTavern JSON / 纯文本；也可以到「登录」直接粘贴人格原文。')
                : (visibleCards.length === 0
                  ? h('div', { style: { padding: 20, textAlign: 'center', color: COLORS.muted, fontSize: 13, border: `1px dashed ${COLORS.border}` } },
                    '没有匹配的卡片，换个搜索词或标签试试。')
                  : h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 10 } },
                    visibleCards.map((card) => h(SettingsCard, {
                      key: card.id,
                      card,
                      isLogin: login?.id === card.id,
                      busy,
                      selected: selectedCards.includes(card.id),
                      onToggleSelect: toggleCardSelection,
                      onEdit: (id) => setEditing(id),
                      onMount: (item) => {
                        void act('login', { cardId: item.id }).then((result) => {
                          if (result !== null) toast(`已挂载：${result.login?.name ?? item.name}`);
                        });
                      },
                      onExport: (item, format) => downloadCard(item, format),
                      onDelete: (item) => removeCard(item),
                    })))))
            : null,

          tab === 'drafts'
            ? (drafts.length === 0
              ? h('div', { style: { padding: 20, textAlign: 'center', color: COLORS.muted, fontSize: 13, border: `1px dashed ${COLORS.border}` } },
                '草稿箱是空的。在对话里贴一段人设，让模型生成草稿；多角色插图则把图片发到对话里，让 AI 拆分（persona_split_image），每个角色会成为一条草稿。')
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                h('div', { style: { display: 'flex', justifyContent: 'flex-end' } },
                  h('button', { type: 'button', disabled: busy, style: buttonStyle('ghost'), onClick: () => { void promoteAllDrafts(); } }, '全部保存为卡')),
                drafts.map((draft) => draftRow(draft, busy, (draftId) => setEditing(draftId), (draftId) => {
                  void act('loginDraft', { cardId: draftId }).then((result) => {
                    if (result !== null) toast('已保存并挂载');
                  });
                }, (draftId) => {
                  void act('deleteDraft', { cardId: draftId }).then((result) => {
                    if (result !== null) toast('已删除草稿');
                  });
                }))))
            : null,

          tab === 'worldbooks' ? h(WorldBookTab, { cards }) : null,

          tab === 'settings'
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 680 } },
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                h('div', { style: { font, fontSize: 13, fontWeight: 600 } }, '你的人设'),
                h('div', { style: { font, fontSize: 12, color: COLORS.muted } },
                  '角色眼里的你。卡片里的 {{user}} 会换成这个名字，简介会作为「对话对象」告诉角色；留空则称呼为「用户」。'),
                h('input', {
                  value: configValue.userName ?? '',
                  maxLength: 40,
                  placeholder: '你的名字（如：旅人）',
                  onChange: (event) => setConfigDraft({ ...configValue, userName: event.target.value }),
                  style: { ...inputStyle(), maxWidth: 260 },
                }),
                h('textarea', {
                  value: configValue.userPersona ?? '',
                  rows: 3,
                  maxLength: 2000,
                  placeholder: '可选：你的身份、外貌、与角色的关系……',
                  onChange: (event) => setConfigDraft({ ...configValue, userPersona: event.target.value }),
                  style: { ...inputStyle(), resize: 'vertical', lineHeight: 1.6 },
                })),
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                h('div', { style: { font, fontSize: 13, fontWeight: 600 } }, '设定条目扫描范围'),
                h('div', { style: { font, fontSize: 12, color: COLORS.muted } },
                  '关键词条目在最近几轮对话（含角色自己的回复）里命中就会注入。0 表示只看你刚发的这一条。'),
                h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
                  h('input', {
                    type: 'number',
                    min: 0,
                    max: 10,
                    step: 1,
                    value: configValue.loreScanDepth ?? 3,
                    onChange: (event) => setConfigDraft({ ...configValue, loreScanDepth: Number(event.target.value) }),
                    style: { ...inputStyle(), width: 90 },
                  }),
                  h('span', { style: { font, fontSize: 12, color: COLORS.faint } }, '轮'))),
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                h('div', { style: { font, fontSize: 13, fontWeight: 600 } }, '剧情'),
                h('div', { style: { font, fontSize: 12, color: COLORS.muted } },
                  '每隔几轮，当前模型在后台读一遍最近的对话，更新前情提要、好感/信任/心情/地点，并让角色记住关于你的事。输入框旁的人格状态片会显示这些状态，点开「剧情」可以手动改。'),
                h('label', { style: { font, fontSize: 13, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                  h('input', {
                    type: 'checkbox',
                    checked: configValue.storyKeeper !== false,
                    onChange: (event) => setConfigDraft({ ...configValue, storyKeeper: event.target.checked }),
                  }),
                  '自动整理剧情，每',
                  h('input', {
                    type: 'number', min: 1, max: 20, step: 1,
                    value: configValue.storyEvery ?? 3,
                    'aria-label': '每几轮整理一次',
                    onChange: (event) => setConfigDraft({ ...configValue, storyEvery: Number(event.target.value) }),
                    style: { ...inputStyle(), width: 64 },
                  }),
                  '轮一次（每次多一次模型调用）'),
                h('label', { style: { font, fontSize: 13, display: 'flex', gap: 8, alignItems: 'center' } },
                  h('input', {
                    type: 'checkbox',
                    checked: configValue.memory !== false,
                    onChange: (event) => setConfigDraft({ ...configValue, memory: event.target.checked }),
                  }),
                  '角色记忆：跨对话记住关于你的事（按角色保存，可在「剧情」里置顶或忘掉）'),
                h('label', { style: { font, fontSize: 13, display: 'flex', gap: 8, alignItems: 'center' } },
                  h('input', {
                    type: 'checkbox',
                    checked: configValue.growth !== false,
                    onChange: (event) => setConfigDraft({ ...configValue, growth: event.target.checked }),
                  }),
                  '人设随剧情成长：整理剧情时让模型提议持久变化，由你采纳或驳回（采纳前的版本留在时间线里）'),
                h('label', { style: { font, fontSize: 13, display: 'flex', gap: 8, alignItems: 'center' } },
                  '出戏检测',
                  h('select', {
                    value: configValue.oocMode ?? 'mark',
                    'aria-label': '出戏检测',
                    onChange: (event) => setConfigDraft({ ...configValue, oocMode: event.target.value }),
                    style: { ...inputStyle(), width: 'auto' },
                  },
                  h('option', { value: 'mark' }, '标记，由我决定是否重写'),
                  h('option', { value: 'auto' }, '自动让角色重写一次'),
                  h('option', { value: 'off' }, '关闭'))),
                configValue.oocMode === 'off'
                  ? null
                  : h('label', { style: { font, fontSize: 13, display: 'flex', gap: 8, alignItems: 'center' } },
                    '判定方式',
                    h('select', {
                      value: configValue.oocJudge ?? 'rules',
                      'aria-label': '出戏判定方式',
                      onChange: (event) => setConfigDraft({ ...configValue, oocJudge: event.target.value }),
                      style: { ...inputStyle(), width: 'auto' },
                    },
                    h('option', { value: 'rules' }, '本地规则（快，不花额度）'),
                    h('option', { value: 'model' }, '模型精查（更准，每轮多一次调用）'))),
                h('div', { style: { font, fontSize: 11, color: COLORS.faint } },
                  configValue.oocJudge === 'model'
                    ? '模型精查：每轮结束时让当前模型对照人设（身份、性格、语气、禁忌）审一遍回复，能抓到性格跑偏这类规则看不出的出戏；每轮多一次短调用，回合结束会晚一两秒；模型不可用时自动退回本地规则。'
                    : '本地规则在每轮结束时检查（自称 AI、助手腔、文档格式、替你说话），不额外调用模型；性格跑偏这类出戏要开「模型精查」才能发现。',
                  ' 重写是追加一条新回复，出戏的那条仍留在记录里；想彻底替换，用回复下方的「分支」。')),
              speechApi() ? h(VoiceSettingsBlock) : null,
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                h('div', { style: { font, fontSize: 13, fontWeight: 600 } }, '注入预算'),
                h('div', { style: { font, fontSize: 12, color: COLORS.muted } },
                  '人格文本超过预算时，依次整段省略示例对话、关键词设定、开场白，仍超出才截断；身份、常驻设定与每轮提醒尽量保留。范围 2000–60000 字符。'),
                h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                  h('input', {
                    type: 'number',
                    min: 2000,
                    max: 60000,
                    step: 500,
                    value: configValue.maxRenderedChars,
                    onChange: (event) => setConfigDraft({ ...configValue, maxRenderedChars: Number(event.target.value) }),
                    style: { ...inputStyle(), width: 140 },
                  }),
                  h('span', { style: { font, fontSize: 12, color: COLORS.faint } }, '字符'),
                  h('div', { style: { flex: '1 1 auto' } }))),
              h('label', { style: { font, fontSize: 13, display: 'flex', gap: 8, alignItems: 'center' } },
                h('input', {
                  type: 'checkbox',
                  checked: configValue.inheritToSubagents === true,
                  onChange: (event) => setConfigDraft({ ...configValue, inheritToSubagents: event.target.checked }),
                }),
                '子会话（subagent / teammate）也继承当前挂载人格'),
              h('label', { style: { font, fontSize: 13, display: 'flex', gap: 8, alignItems: 'center' } },
                h('input', {
                  type: 'checkbox',
                  checked: configValue.enrichFromWeb !== false,
                  onChange: (event) => setConfigDraft({ ...configValue, enrichFromWeb: event.target.checked }),
                }),
                '导入时联网补全设定（查 wiki / 官方资料，只补空缺并标注来源）'),
              h('label', { style: { font, fontSize: 13, display: 'flex', gap: 8, alignItems: 'center' } },
                h('input', {
                  type: 'checkbox',
                  checked: configValue.audit !== false,
                  onChange: (event) => setConfigDraft({ ...configValue, audit: event.target.checked }),
                }),
                '记录审计日志（登录、卡片、导入与配置变更写入 audit.jsonl）'),
              h('div', {
                style: {
                  display: 'flex',
                  gap: 10,
                  alignItems: 'center',
                  paddingTop: 12,
                  borderTop: `1px solid ${COLORS.border}`,
                },
              },
              configDirty
                ? h('span', { style: { font, fontSize: 12, color: COLORS.warn } }, '有未保存的修改')
                : h('span', { style: { font, fontSize: 12, color: COLORS.faint } }, '改动保存在 ~/.dsh-persona/config.json'),
              h('div', { style: { flex: '1 1 auto' } }),
              h('button', {
                type: 'button',
                disabled: busy || !configDirty,
                style: buttonStyle('primary'),
                onClick: saveConfig,
              }, configDirty ? '保存设置' : '已保存')),
              h('div', { style: { borderTop: `1px solid ${COLORS.border}`, paddingTop: 14, display: 'flex', flexDirection: 'column', gap: 6 } },
                h('div', { style: { font, fontSize: 13, fontWeight: 600 } }, '备份与恢复'),
                h('div', { style: { font, fontSize: 12, color: COLORS.muted } },
                  '导出为单个 JSON（包含全部卡片）；恢复时按下面的策略处理同名卡。'),
                h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 4 } },
                  h('button', { type: 'button', style: buttonStyle(), onClick: downloadBackup }, '导出备份'),
                  h('button', { type: 'button', style: buttonStyle(), onClick: () => backupInputRef.current?.click() }, '从备份恢复'),
                  h('select', {
                    value: restoreMode,
                    onChange: (event) => setRestoreMode(event.target.value),
                    style: { ...inputStyle(), width: 'auto' },
                  },
                  h('option', { value: 'copy' }, '同名卡：新建一份'),
                  h('option', { value: 'skip' }, '同名卡：跳过'),
                  h('option', { value: 'overwrite' }, '同名卡：覆盖'),
                  ),
                  h('input', {
                    ref: backupInputRef,
                    type: 'file',
                    accept: '.json,application/json',
                    style: { display: 'none' },
                    onChange: (event) => { void onBackupPicked(event); },
                  }))),
              h('div', { style: { borderTop: `1px solid ${COLORS.border}`, paddingTop: 14, display: 'flex', flexDirection: 'column', gap: 6 } },
                h('div', { style: { font, fontSize: 13, fontWeight: 600 } }, '最近活动'),
                (Array.isArray(data?.recent) && data.recent.length > 0
                  ? data.recent.map((event, index) => h('div', {
                    key: index,
                    style: { font, fontSize: 11, color: COLORS.muted, display: 'flex', gap: 8, flexWrap: 'wrap' },
                  },
                  h('span', { style: { color: COLORS.faint } }, event.at ? new Date(event.at).toLocaleString() : ''),
                  h('span', {}, EVENT_LABELS[event.type] ?? event.type),
                  event.cardId ? h('span', { style: { color: COLORS.faint } }, event.cardId) : null))
                  : h('div', { style: { font, fontSize: 12, color: COLORS.faint } }, '还没有活动记录。'))),
              h('div', { style: { font, fontSize: 11, color: COLORS.faint, lineHeight: 1.7 } },
                '数据目录：~/.dsh-persona/（state.json、config.json、personas/、drafts/、audit.jsonl）。'))
            : null,
          ));
    }

    function PersonaPanelIcon({ size }) {
      const px = Number.isFinite(size) ? size : 16;
      return h('svg', {
        width: px,
        height: px,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('circle', { cx: 8, cy: 5.2, r: 2.5 }),
      h('path', { d: 'M3.2 13.4c0-2.5 2.1-4.2 4.8-4.2s4.8 1.7 4.8 4.2' }));
    }

    // ---------------------------------------------------------------------
    // Draft rows (shared by the 草稿 tab)
    // ---------------------------------------------------------------------

    function draftRow(draft, busy, onEdit, onLoginDraft, onDelete) {
      return h('div', {
        key: draft.id,
        style: {
          border: `1px solid ${COLORS.border}`,
          borderRadius: 8,
          padding: '10px 12px',
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          background: COLORS.layer,
        },
      },
      h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          h('span', { style: { font, fontWeight: 600, color: COLORS.text } }, draft.name),
          smallLabel(draft.mode === 'augment' ? '允许补全' : '严格映射', draft.mode === 'augment' ? COLORS.warn : COLORS.muted)),
        h('div', { style: { font, fontSize: 12, color: COLORS.muted, marginTop: 2 } },
          `来源：${draft.source?.origin || draft.source?.type || '对话'} · ${draft.createdAt ? new Date(draft.createdAt).toLocaleString() : ''}`),
        draft.description
          ? h('div', { style: { font, fontSize: 12, color: COLORS.text, marginTop: 2 } }, draft.description)
          : null),
      h('div', { style: { display: 'flex', gap: 6, flex: '0 0 auto' } },
        h('button', {
          type: 'button',
          style: buttonStyle('ghost'),
          onClick: () => onEdit(draft.id),
        }, '编辑'),
        h('button', {
          type: 'button',
          disabled: busy,
          style: buttonStyle('primary'),
          onClick: () => onLoginDraft(draft.id),
        }, '保存并挂载'),
        h('button', {
          type: 'button',
          disabled: busy,
          style: buttonStyle('danger'),
          onClick: () => onDelete(draft.id),
        }, '删除')));
    }

    // ---------------------------------------------------------------------
    // Card editor (settings → 卡片库 → 编辑)
    // ---------------------------------------------------------------------

    const SECTION_FIELDS = [
      ['identity', '身份与背景', 8, '角色是谁：身份、外貌、经历、与 {{user}} 的关系。'],
      ['personality', '性格与行为准则', 8, '性格、价值观、做事方式。'],
      ['style', '语言风格', 4, '口癖、称呼、句式、语气。'],
      ['scenario', '场景', 3, '可选：对话发生的时间、地点与当前处境。'],
      ['examples', '示例对话', 5, '可选：几段 {{user}}: … / {{char}}: … 的示范，用来定住说话方式。'],
      ['boundaries', '禁忌与边界', 4, '不会做、不会说的事。'],
      ['opening', '开场白', 5, '新对话的第一句。多个开场白用单独一行「### 开场 2」分隔。'],
      ['reminder', '每轮提醒', 2, '可选：每轮都要遵守的一两条要点（放在人格段最后，防止出戏）。'],
      ['situations', '情境', 5, '可选：同一角色的几套表现，每套一个「### 名字」，可加「- keys: 剑, 敌人」按关键词切换，或「- when: 好感 >= 85」按状态切换，下面写这一情境下的表现。一次只生效一套；也可在对话的「剧情」里手动指定。'],
      ['conditions', '条件表现', 3, '可选：一行一条「- 条件：表现」，如「- 好感 >= 60：说话更坦率」「- 心情 = 生气 且 信任 < 40：回答很短」。可用 好感、信任、心情、地点、情境、轮数 和自定义状态；条件成立时才注入。'],
    ];

    /** Mirror of lib/cards.js splitGreetings for the editor. */
    function splitGreetings(opening) {
      const text = String(opening ?? '').trim();
      if (text.length === 0) return [];
      const parts = text.split(/^###[ \t]*(?:开场白?|greeting)[^\n]*$/im).map((part) => part.trim()).filter((part) => part.length > 0);
      return parts.length > 0 ? parts : [text];
    }

    function inputStyle() {
      return {
        font,
        fontSize: 13,
        color: COLORS.text,
        background: COLORS.layer2,
        border: `1px solid ${COLORS.border}`,
        borderRadius: 6,
        padding: '6px 9px',
        width: '100%',
        boxSizing: 'border-box',
        outline: 'none',
      };
    }

    function field(label, control) {
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        h('span', { style: { font, fontSize: 12, color: COLORS.muted } }, label),
        control);
    }

    function blankCardDraft() {
      return {
        name: '',
        description: '',
        tags: '',
        sections: {},
        lore: [],
        options: { examples: 'always', opening: 'first', greeting: 0 },
      };
    }

    /** Convert editor lore rows (keys kept as text) into the payload shape. */
    function lorePayload(lore) {
      return (Array.isArray(lore) ? lore : [])
        .map((entry) => ({
          title: String(entry.title ?? '').trim(),
          keys: String(entry.keys ?? '').split(/[,，、]/u).map((key) => key.trim()).filter((key) => key.length > 0),
          mode: entry.mode,
          content: String(entry.content ?? '').trim(),
        }))
        .filter((entry) => entry.title.length > 0 && entry.content.length > 0);
    }

    /** Stable signature of the editable fields, used for the unsaved-changes guard. */
    function draftSignature(draft) {
      return JSON.stringify({
        name: draft.name,
        description: draft.description,
        tags: String(draft.tags ?? ''),
        sections: draft.sections ?? {},
        lore: (draft.lore ?? []).map((entry) => ({
          title: entry.title,
          keys: entry.keys,
          mode: entry.mode,
          content: entry.content,
        })),
        options: draft.options ?? {},
      });
    }

    const TIMELINE_KINDS = {
      version: ['版本', null],
      'growth-accepted': ['成长', 'success'],
      'growth-rejected': ['驳回的建议', null],
      'growth-pending': ['待确认', 'warn'],
      memory: ['记忆', null],
    };

    /**
     * A character's timeline: growth suggestions waiting for a decision, then
     * versions (restorable), decided suggestions and memories, newest first.
     */
    function TimelinePanel(props) {
      const { timeline, onClose, onRestore, onDecide } = props;
      const pending = timeline?.pending ?? [];
      const events = (timeline?.timeline ?? []).filter((event) => event.kind !== 'growth-pending');
      const sectionNames = { identity: '身份与背景', personality: '性格与行为准则', style: '语言风格', scenario: '场景', boundaries: '禁忌与边界', reminder: '每轮提醒' };
      return h('div', {
        style: { border: `1px solid ${COLORS.border}`, borderRadius: 8, padding: '10px 12px', background: COLORS.layer2, display: 'flex', flexDirection: 'column', gap: 6 },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
        h('span', { style: { font, fontSize: 12, fontWeight: 600 } }, '时间线'),
        h('span', { style: { font, fontSize: 11, color: COLORS.faint } }, timeline === null ? '读取中…' : '人设如何随剧情变化；任何一个版本都能恢复'),
        h('div', { style: { flex: '1 1 auto' } }),
        h('button', { type: 'button', style: buttonStyle('ghost'), onClick: onClose }, '关闭')),
      ...pending.map((proposal) => h('div', {
        key: proposal.id,
        style: { display: 'flex', flexDirection: 'column', gap: 4, padding: '6px 8px', borderRadius: 6, border: `1px solid ${COLORS.border}`, background: COLORS.layer, font, fontSize: 12 },
      },
      h('span', null, h('b', null, `成长建议 · ${sectionNames[proposal.section] ?? proposal.section}：`), proposal.text),
      proposal.reason ? h('span', { style: { color: COLORS.muted } }, `依据：${proposal.reason}`) : null,
      h('div', { style: { display: 'flex', gap: 6 } },
        h('button', { type: 'button', style: buttonStyle('primary'), onClick: () => onDecide(proposal, true) }, '采纳'),
        h('button', { type: 'button', style: buttonStyle('ghost'), onClick: () => onDecide(proposal, false) }, '驳回')))),
      timeline !== null && events.length === 0
        ? h('div', { style: { font, fontSize: 12, color: COLORS.faint } }, '还没有记录（每次保存前会留一版；聊天中角色的成长与记忆也会出现在这里）')
        : null,
      ...events.slice(0, 80).map((event, index) => {
        const [kindLabel, tone] = TIMELINE_KINDS[event.kind] ?? [event.kind, null];
        return h('div', { key: `${event.kind}-${event.version ?? event.id ?? index}`, style: { display: 'flex', alignItems: 'flex-start', gap: 8, font, fontSize: 12 } },
          h('span', { style: { color: COLORS.faint, whiteSpace: 'nowrap', minWidth: 120 } }, event.at ? new Date(event.at).toLocaleString() : ''),
          smallLabel(kindLabel, tone === 'success' ? COLORS.success : tone === 'warn' ? COLORS.warn : undefined),
          h('span', { style: { flex: '1 1 auto', color: event.kind === 'growth-rejected' ? COLORS.faint : COLORS.text } },
            `${event.pinned ? '📌 ' : ''}${event.label}${event.reason ? `（${event.reason}）` : ''}`),
          event.kind === 'version'
            ? h('button', { type: 'button', style: buttonStyle('ghost'), onClick: () => onRestore(event.version) }, '恢复')
            : null);
      }));
    }

    /**
     * Who the user is to this character: overrides the global persona while
     * this card is mounted (a conversation's own identity still wins).
     */
    /**
     * Editable lore rows (title, mode, keys, body), shared by the card editor
     * and the world book editor. Keys are kept as comma-separated text.
     */
    function loreRows(lore, patchLore, removeLore) {
      return lore.map((entry, index) => h('div', {
        key: index,
        'data-lore-row': index,
        style: {
          border: `1px solid ${COLORS.border}`,
          borderRadius: 8,
          padding: 8,
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          background: COLORS.layer,
        },
      },
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
        h('input', {
          value: entry.title,
          placeholder: '条目标题',
          'aria-label': '条目标题',
          onChange: (event) => patchLore(index, { title: event.target.value }),
          style: { ...inputStyle(), width: 'auto', flex: '1 1 160px' },
        }),
        h('select', {
          value: entry.mode,
          'aria-label': '注入方式',
          onChange: (event) => patchLore(index, { mode: event.target.value }),
          style: { ...inputStyle(), width: 'auto', flex: '0 0 116px' },
        },
        h('option', { value: 'keyword' }, '关键词命中'),
        h('option', { value: 'always' }, '每轮常驻'),
        h('option', { value: 'off' }, '关闭')),
        h('button', { type: 'button', style: buttonStyle('danger'), onClick: () => removeLore(index) }, '删除')),
      h('input', {
        value: entry.keys,
        placeholder: '触发关键词，用逗号分隔（如：十年，迟到，落款）',
        'aria-label': '触发关键词',
        onChange: (event) => patchLore(index, { keys: event.target.value }),
        style: inputStyle(),
      }),
      h('textarea', {
        value: entry.content,
        rows: 3,
        placeholder: '条目正文',
        'aria-label': '条目正文',
        onChange: (event) => patchLore(index, { content: event.target.value }),
        style: { ...inputStyle(), resize: 'vertical', lineHeight: 1.6 },
      })));
    }

    /** Editor rows → stored world book entries. */
    function worldDraft(book) {
      return {
        ...book,
        entries: (book.entries ?? []).map((entry) => ({ ...entry, keys: (entry.keys ?? []).join('，') })),
      };
    }

    /**
     * 世界书: lore collections shared by several cards. Each book is on for
     * every conversation or only for the cards bound to it; entries use the
     * same keyword rules as card lore. Imports SillyTavern world info JSON.
     */
    function WorldBookTab(props) {
      const { cards } = props;
      const [books, setBooks] = React.useState(null);
      const [selected, setSelected] = React.useState(null);
      const [draft, setDraft] = React.useState(null);
      const [baseline, setBaseline] = React.useState('');
      const fileRef = React.useRef(null);

      const reload = async (pick) => {
        try {
          const response = await fetch(`${API}/worldbooks`, { cache: 'no-store', credentials: 'same-origin' });
          const data = await response.json();
          if (data?.ok !== true) throw new Error(data?.error ?? 'load-failed');
          setBooks(data.books);
          const target = data.books.find((book) => book.id === (pick ?? selected)) ?? null;
          setSelected(target?.id ?? null);
          const next = target === null ? null : worldDraft(target);
          setDraft(next);
          setBaseline(JSON.stringify(next));
        } catch (caught) {
          toastError(`世界书加载失败：${String(caught?.message ?? caught)}`);
          setBooks([]);
        }
      };
      React.useEffect(() => { void reload(); }, []);

      const dirty = draft !== null && JSON.stringify(draft) !== baseline;
      const choose = (book) => {
        if (dirty && !window.confirm('当前世界书有未保存的修改，确定切换吗？')) return;
        setSelected(book.id);
        const next = worldDraft(book);
        setDraft(next);
        setBaseline(JSON.stringify(next));
      };
      const create = async () => {
        if (dirty && !window.confirm('当前世界书有未保存的修改，确定新建吗？')) return;
        const result = await act('saveWorldBook', { book: { name: '新世界书', scope: 'cards', entries: [] } });
        if (result?.book) {
          toast('已新建世界书');
          await reload(result.book.id);
        }
      };
      const save = async () => {
        const result = await act('saveWorldBook', {
          book: {
            id: draft.id,
            name: draft.name,
            description: draft.description,
            enabled: draft.enabled,
            scope: draft.scope,
            cardIds: draft.cardIds,
            entries: lorePayload(draft.entries),
          },
        });
        if (result?.book) {
          toast(`已保存「${result.book.name}」`);
          await reload(result.book.id);
        }
      };
      const remove = async () => {
        if (!window.confirm(`删除世界书「${draft.name}」？此操作不可恢复。`)) return;
        const result = await act('deleteWorldBook', { bookId: draft.id });
        if (result !== null) {
          toast('已删除世界书');
          setSelected(null);
          await reload(null);
        }
      };
      const onImport = async (event) => {
        const files = Array.from(event.target.files ?? []);
        event.target.value = '';
        let last = null;
        for (const file of files.slice(0, 10)) {
          const text = await file.text();
          const result = await act('importWorldBook', { text, filename: file.name });
          if (result?.book) {
            last = result.book;
            toast(`已导入「${result.book.name}」（${result.book.entries.length} 条）`);
          }
        }
        if (last !== null) await reload(last.id);
      };
      const patch = (next) => setDraft({ ...draft, ...next });
      const patchEntry = (index, next) => patch({ entries: draft.entries.map((entry, at) => (at === index ? { ...entry, ...next } : entry)) });
      const removeEntry = (index) => patch({ entries: draft.entries.filter((_, at) => at !== index) });
      const addEntry = () => patch({ entries: [...draft.entries, { title: '', keys: '', mode: 'keyword', content: '' }] });
      const toggleCard = (id) => patch({ cardIds: draft.cardIds.includes(id) ? draft.cardIds.filter((other) => other !== id) : [...draft.cardIds, id] });
      const scopeLabel = (book) => (book.enabled === false ? '已停用'
        : book.scope === 'global' ? '所有对话' : `绑定 ${book.cardIds.length} 个角色`);

      if (books === null) return h('div', { style: { font, fontSize: 12, color: COLORS.muted } }, '加载中…');
      return h('div', { 'data-persona-worldbooks': '', style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h('div', { style: { font, fontSize: 12, color: COLORS.muted, lineHeight: 1.7 } },
          '世界书是多张卡共用的设定集（地名、势力、规则、历史……）。常驻条目每轮都带，关键词条目在最近对话提到关键词时才带；群聊里只注入一次。可以导入酒馆（SillyTavern）的世界书 JSON。'),
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
          h('button', { type: 'button', style: buttonStyle(), onClick: () => void create() }, '＋ 新建世界书'),
          h('button', { type: 'button', style: buttonStyle('ghost'), onClick: () => fileRef.current?.click() }, '导入酒馆世界书'),
          h('input', { ref: fileRef, type: 'file', accept: '.json,application/json', multiple: true, style: { display: 'none' }, 'data-worldbook-import': '', onChange: (event) => { void onImport(event); } })),
        books.length === 0
          ? h('div', { style: { font, fontSize: 12, color: COLORS.faint } }, '还没有世界书。')
          : h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            ...books.map((book) => h('button', {
              key: book.id,
              type: 'button',
              'data-worldbook': book.id,
              onClick: () => choose(book),
              style: {
                ...buttonStyle(book.id === selected ? 'primary' : undefined),
                display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2, padding: '6px 10px',
                opacity: book.enabled === false ? 0.6 : 1,
              },
            },
            h('span', { style: { fontSize: 13 } }, book.name),
            h('span', { style: { fontSize: 11, opacity: 0.8 } }, `${book.entries.length} 条 · ${scopeLabel(book)}`)))),
        draft === null
          ? null
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10, borderTop: `1px solid ${COLORS.border}`, paddingTop: 12 } },
            h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' } },
              h('div', { style: { flex: '1 1 220px' } }, field('书名', h('input', { value: draft.name, maxLength: 60, 'aria-label': '书名', onChange: (event) => patch({ name: event.target.value }), style: inputStyle() }))),
              h('div', { style: { flex: '0 0 200px' } }, field('生效范围', h('select', {
                value: draft.scope,
                'aria-label': '生效范围',
                onChange: (event) => patch({ scope: event.target.value }),
                style: inputStyle(),
              },
              h('option', { value: 'cards' }, '只对绑定的角色'),
              h('option', { value: 'global' }, '所有对话')))),
              h('label', { style: { font, fontSize: 13, display: 'flex', gap: 6, alignItems: 'center', paddingBottom: 6 } },
                h('input', { type: 'checkbox', checked: draft.enabled !== false, onChange: (event) => patch({ enabled: event.target.checked }) }),
                '启用')),
            field('简介（可选，只给你看）', h('input', { value: draft.description ?? '', maxLength: 300, onChange: (event) => patch({ description: event.target.value }), style: inputStyle() })),
            draft.scope === 'cards'
              ? field(`绑定的角色（${draft.cardIds.length}）${draft.cardIds.length === 0 ? ' · 还没绑定，这本书暂时不会生效' : ''}`, cards.length === 0
                ? h('div', { style: { font, fontSize: 12, color: COLORS.faint } }, '还没有卡片。')
                : h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                  ...cards.map((card) => h('label', {
                    key: card.id,
                    style: {
                      font, fontSize: 12, display: 'flex', gap: 4, alignItems: 'center',
                      border: `1px solid ${draft.cardIds.includes(card.id) ? COLORS.accent : COLORS.border}`,
                      borderRadius: 999, padding: '2px 8px', cursor: 'pointer',
                    },
                  },
                  h('input', { type: 'checkbox', checked: draft.cardIds.includes(card.id), onChange: () => toggleCard(card.id), 'aria-label': `绑定 ${card.name}` }),
                  card.name))))
              : null,
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              h('span', { style: { font, fontSize: 12, color: COLORS.muted } }, `条目（${draft.entries.length}）`),
              h('div', { style: { flex: '1 1 auto' } }),
              h('button', { type: 'button', style: buttonStyle('ghost'), onClick: addEntry }, '＋ 添加条目')),
            ...loreRows(draft.entries, patchEntry, removeEntry),
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
              h('button', { type: 'button', style: buttonStyle(), disabled: !dirty, onClick: () => void save() }, dirty ? '保存' : '已保存'),
              h('a', {
                href: `${API}/worldbook/export?id=${encodeURIComponent(draft.id)}`,
                download: `${draft.name}.json`,
                style: { ...buttonStyle('ghost'), textDecoration: 'none', display: 'inline-flex', alignItems: 'center' },
              }, '导出酒馆格式'),
              h('div', { style: { flex: '1 1 auto' } }),
              h('button', { type: 'button', style: buttonStyle('danger'), onClick: () => void remove() }, '删除世界书'))));
    }

    /**
     * 立绘 editor: one image per expression. The label picks preset trigger
     * words (开心/生气/难过/害羞/惊讶/平静); custom words override them.
     */
    function PortraitFields(props) {
      const { cardId } = props;
      const [items, setItems] = React.useState(null);
      const [saved, setSaved] = React.useState('[]');
      const [uploading, setUploading] = React.useState(false);
      const fileRef = React.useRef(null);
      const load = (list) => {
        const rows = list.map((item) => ({ ...item, keys: (item.keys ?? []).join('，') }));
        setItems(rows);
        setSaved(JSON.stringify(rows));
      };
      React.useEffect(() => {
        let alive = true;
        void fetch(`${API}/portraits?id=${encodeURIComponent(cardId)}`, { cache: 'no-store', credentials: 'same-origin' })
          .then((response) => response.json())
          .then((data) => { if (alive && data?.ok === true) load(data.items); })
          .catch(() => { /* optional */ });
        return () => { alive = false; };
      }, [cardId]);
      if (items === null) return null;
      const dirty = JSON.stringify(items) !== saved;
      const payload = (rows) => rows.map((item) => ({ id: item.id, label: item.label, keys: item.keys, image: item.image }));
      const upload = async (event) => {
        const files = Array.from(event.target.files ?? []).slice(0, 12);
        event.target.value = '';
        setUploading(true);
        let latest = null;
        for (const file of files) {
          const label = file.name.replace(/\.[a-z0-9]+$/i, '').slice(0, 20);
          try {
            const response = await fetch(`${API}/portraits?id=${encodeURIComponent(cardId)}&label=${encodeURIComponent(label)}`, {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/octet-stream', [ACTION_HEADER]: '1' },
              body: await file.arrayBuffer(),
            });
            const data = await response.json();
            if (data?.ok !== true) throw new Error(data?.message ?? data?.error ?? `HTTP ${response.status}`);
            latest = data.items;
          } catch (caught) {
            toastError(`${file.name}：${String(caught?.message ?? caught)}`);
          }
        }
        setUploading(false);
        if (latest !== null) {
          load(latest);
          toast('已添加立绘');
        }
      };
      const save = (rows) => void act('savePortraits', { cardId, items: payload(rows) }).then((result) => {
        if (result?.items) {
          load(result.items);
          toast('立绘已保存');
        }
      });
      const patchItem = (index, next) => setItems(items.map((item, at) => (at === index ? { ...item, ...next } : item)));
      const move = (index) => {
        if (index === 0) return;
        const rows = [...items];
        const [item] = rows.splice(index, 1);
        rows.unshift(item);
        setItems(rows);
      };
      return field(`立绘（${items.length}）· 按角色刚说的话和心情切换表情`, h('div', { 'data-persona-portrait-editor': '', style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        h('div', { style: { font, fontSize: 11, color: COLORS.faint, lineHeight: 1.6 } },
          '每张图一个表情，名字用「开心 / 生气 / 难过 / 害羞 / 惊讶 / 平静」会自带触发词，也可以自己填。第一张是默认表情；对话里会浮在输入框右上方。'),
        items.length === 0 ? null : h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
          ...items.map((item, index) => h('div', {
            key: item.id,
            style: { width: 150, border: `1px solid ${index === 0 ? COLORS.accent : COLORS.border}`, borderRadius: 8, padding: 6, display: 'flex', flexDirection: 'column', gap: 4 },
          },
          h('img', { src: `${API}/image?id=${encodeURIComponent(item.image.replace(/^img:/, ''))}`, alt: item.label, style: { width: '100%', height: 120, objectFit: 'contain', background: COLORS.layer, borderRadius: 6 } }),
          h('input', { value: item.label, maxLength: 20, 'aria-label': '表情名', placeholder: '表情名', onChange: (event) => patchItem(index, { label: event.target.value }), style: { ...inputStyle(), padding: '3px 6px' } }),
          h('input', { value: item.keys, 'aria-label': '触发词', placeholder: '触发词（可空）', onChange: (event) => patchItem(index, { keys: event.target.value }), style: { ...inputStyle(), padding: '3px 6px', fontSize: 11 } }),
          h('div', { style: { display: 'flex', gap: 4, flexWrap: 'wrap' } },
            index === 0
              ? h('span', { style: { font, fontSize: 11, color: COLORS.accent, padding: '2px 4px' } }, '默认')
              : h('button', { type: 'button', style: { ...buttonStyle('ghost'), fontSize: 11, padding: '2px 4px' }, onClick: () => move(index) }, '设为默认'),
            h('button', {
              type: 'button', style: { ...buttonStyle('ghost'), fontSize: 11, padding: '2px 4px' },
              onClick: () => void act('useAvatarFromPortrait', { cardId, portraitId: item.id }).then((result) => { if (result !== null) toast('已设为头像'); }),
            }, '作头像'),
            h('button', { type: 'button', style: { ...buttonStyle('ghost'), fontSize: 11, padding: '2px 4px', color: COLORS.danger }, onClick: () => save(items.filter((_, at) => at !== index)) }, '删除'))))),
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
          h('button', { type: 'button', style: buttonStyle(), disabled: uploading, onClick: () => fileRef.current?.click() }, uploading ? '上传中…' : '＋ 添加立绘'),
          dirty ? h('button', { type: 'button', style: buttonStyle('primary'), onClick: () => save(items) }, '保存立绘') : null,
          h('input', { ref: fileRef, type: 'file', accept: 'image/png,image/jpeg,image/webp', multiple: true, style: { display: 'none' }, 'data-portrait-upload': '', onChange: (event) => { void upload(event); } }))));
    }

    function CardUserFields(props) {
      const { cardId } = props;
      const [value, setValue] = React.useState(null);
      const [saved, setSaved] = React.useState(null);
      React.useEffect(() => {
        let alive = true;
        void fetch(`${API}/timeline?id=${encodeURIComponent(cardId)}`, { cache: 'no-store', credentials: 'same-origin' })
          .then((response) => response.json())
          .then((data) => {
            if (!alive || data?.ok !== true) return;
            const next = { name: data.cardUser?.name ?? '', persona: data.cardUser?.persona ?? '' };
            setValue(next);
            setSaved(next);
          })
          .catch(() => { /* optional */ });
        return () => { alive = false; };
      }, [cardId]);
      if (value === null) return null;
      const dirty = saved === null || value.name !== saved.name || value.persona !== saved.persona;
      return field('对这个角色而言，你是…', h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h('input', { value: value.name, maxLength: 40, placeholder: '你的名字（留空用设置里的「你的人设」）', 'aria-label': '对这个角色而言你的名字', onChange: (event) => setValue({ ...value, name: event.target.value }), style: inputStyle() }),
        h('textarea', { value: value.persona, rows: 2, maxLength: 2000, placeholder: '你和这个角色的关系、你的身份……只在挂载这个角色时生效', 'aria-label': '对这个角色而言你的身份', onChange: (event) => setValue({ ...value, persona: event.target.value }), style: { ...inputStyle(), resize: 'vertical' } }),
        dirty
          ? h('div', null, h('button', {
            type: 'button', style: buttonStyle(),
            onClick: () => void act('setCardUser', { cardId, ...value }).then((result) => {
              if (result !== null) {
                setSaved(value);
                toast('已保存你在这个角色面前的身份');
              }
            }),
          }, '保存身份'))
          : null));
    }

    function CardEditor(props) {
      const { cardId, onClose } = props;
      const isNew = cardId === null;
      const [draft, setDraft] = React.useState(isNew ? blankCardDraft() : null);
      const [baseline, setBaseline] = React.useState(isNew ? draftSignature(blankCardDraft()) : null);
      const [isDraftCard, setIsDraftCard] = React.useState(false);
      const [preview, setPreview] = React.useState(null);
      const [simulate, setSimulate] = React.useState('');
      const [error, setError] = React.useState(null);
      const [saving, setSaving] = React.useState(false);
      const [savingKind, setSavingKind] = React.useState(null);
      const [workAsk, setWorkAsk] = React.useState(false);
      const [workInput, setWorkInput] = React.useState('');
      const [historyOpen, setHistoryOpen] = React.useState(false);
      const [timeline, setTimeline] = React.useState(null);
      const enrichAbort = React.useRef(null);

      const dirty = draft !== null && baseline !== null && draftSignature(draft) !== baseline;

      const requestClose = () => {
        if (dirty && !window.confirm('有未保存的修改，确定离开吗？')) return;
        onClose(false);
      };

      const runEnrich = (work) => {
        setSaving(true);
        setSavingKind('enrich');
        setError(null);
        const controller = new AbortController();
        enrichAbort.current = controller;
        void enrichCardAction(cardId, work, controller.signal).then((result) => {
          setSaving(false);
          setSavingKind(null);
          enrichAbort.current = null;
          if (controller.signal.aborted) {
            toast('已取消补全', 'info');
            return;
          }
          if (result?.ok !== true) {
            if (result?.error === 'no-work') {
              setWorkAsk(true);
              return;
            }
            setError(String(result?.message ?? result?.error ?? '联网补全失败'));
            return;
          }
          toast(`联网补全：${Array.isArray(result.enrichment?.added) ? result.enrichment.added.length : 0} 个分节、${result.enrichment?.loreAdded ?? 0} 条设定`);
          onClose(true);
        });
      };

      const loadTimeline = () => fetch(`${API}/timeline?id=${encodeURIComponent(cardId)}`, { cache: 'no-store', credentials: 'same-origin' })
        .then(async (response) => {
          const data = await response.json();
          if (data?.ok === true) setTimeline(data);
        })
        .catch(() => { /* the timeline is optional */ });
      const openHistory = () => {
        setHistoryOpen(true);
        setTimeline(null);
        void loadTimeline();
      };
      const decideGrowth = (proposal, accept) => {
        void act('resolveGrowth', { cardId, proposalId: proposal.id, accept }).then((result) => {
          if (result === null) {
            setError(getSnapshot().error ?? '操作失败');
            return;
          }
          toast(accept ? '已采纳，人设更新了（旧版本留在时间线里）' : '已驳回');
          if (accept) onClose(true);
          else void loadTimeline();
        });
      };

      const restoreVersion = (at) => {
        if (!window.confirm('恢复到这一版？当前内容会先存进历史，可再恢复回来。')) return;
        void act('restoreVersion', { cardId, at }).then((result) => {
          if (result === null) {
            setError(getSnapshot().error ?? '恢复失败');
            return;
          }
          toast('已恢复到所选版本');
          onClose(true);
        });
      };

      React.useEffect(() => {
        if (isNew) {
          setDraft(blankCardDraft());
          return undefined;
        }
        let alive = true;
        fetch(`${API}/card?id=${encodeURIComponent(cardId)}`, { cache: 'no-store', credentials: 'same-origin' })
          .then(async (response) => {
            const data = await response.json();
            if (!response.ok || data?.ok !== true) throw new Error(data?.error ?? 'load-failed');
            return data.card;
          })
          .then((card) => {
            if (!alive) return;
            const next = {
              name: card.name,
              description: card.description ?? '',
              tags: (card.tags ?? []).join('，'),
              sections: { ...(card.sections ?? {}) },
              lore: (card.lore ?? []).map((entry) => ({
                title: entry.title ?? '',
                keys: (entry.keys ?? []).join('，'),
                mode: entry.mode ?? 'keyword',
                content: entry.content ?? '',
              })),
              options: {
                examples: card.options?.examples ?? 'always',
                opening: card.options?.opening ?? 'first',
                greeting: Number.isInteger(card.options?.greeting) ? card.options.greeting : 0,
              },
              sources: Array.isArray(card.sources) ? card.sources : [],
              source: card.source ?? {},
            };
            setDraft(next);
            setBaseline(draftSignature(next));
            setIsDraftCard(card.draft === true);
          })
          .catch((caught) => { if (alive) setError(String(caught?.message ?? caught)); });
        return () => { alive = false; };
      }, [cardId, isNew]);

      React.useEffect(() => {
        if (draft === null) return undefined;
        const timer = setTimeout(() => {
          void fetch(`${API}/preview`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              card: { name: draft.name, sections: draft.sections, lore: lorePayload(draft.lore), options: draft.options },
              cardId: isNew ? undefined : cardId,
              userText: simulate,
            }),
          })
            .then(async (response) => {
              const data = await response.json();
              if (data?.ok === true) setPreview(data);
            })
            .catch(() => { /* preview is best-effort */ });
        }, 250);
        return () => clearTimeout(timer);
      }, [draft, simulate]);

      if (error !== null && draft === null) {
        return h('div', { style: { padding: 16, display: 'flex', flexDirection: 'column', gap: 10 } },
          errorBox(`读取失败：${error}`),
          h('button', { type: 'button', style: buttonStyle('ghost'), onClick: () => onClose(false) }, '返回'));
      }

      if (draft === null) {
        return h('div', { style: { padding: 16, font, fontSize: 12, color: COLORS.muted } }, '读取中…');
      }

      const patchDraft = (next) => setDraft({ ...draft, ...next });
      const greetings = splitGreetings(draft.sections.opening);
      const patchSection = (key, value) => setDraft({ ...draft, sections: { ...draft.sections, [key]: value } });
      const patchLore = (index, next) => setDraft({
        ...draft,
        lore: draft.lore.map((entry, at) => (at === index ? { ...entry, ...next } : entry)),
      });
      const addLore = () => setDraft({ ...draft, lore: [...draft.lore, { title: '', keys: '', mode: 'keyword', content: '' }] });
      const removeLore = (index) => setDraft({ ...draft, lore: draft.lore.filter((_, at) => at !== index) });

      const save = () => {
        setSaving(true);
        setSavingKind('save');
        setError(null);
        const payload = {
          name: draft.name,
          description: draft.description,
          tags: String(draft.tags).split(/[,，、]/u).map((tag) => tag.trim()).filter((tag) => tag.length > 0),
          sections: draft.sections,
          lore: lorePayload(draft.lore),
          options: draft.options,
        };
        const request = isNew ? act('createCard', { card: payload }) : act('saveCard', { cardId, card: payload });
        void request.then((result) => {
          setSaving(false);
          setSavingKind(null);
          if (result === null) {
            setError(getSnapshot().error ?? '保存失败');
            return;
          }
          toast(isNew ? '已新建人格卡' : isDraftCard ? '已保存草稿' : '已保存');
          onClose(true);
        });
      };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
          h('button', { type: 'button', style: buttonStyle('ghost'), onClick: requestClose }, '← 返回'),
          h('span', { style: { font, fontSize: 15, fontWeight: 600 } },
            isNew ? '新建人格' : isDraftCard ? `编辑草稿「${draft.name}」` : `编辑「${draft.name}」`),
          dirty ? h('span', { style: { font, fontSize: 11, color: COLORS.warn } }, '● 未保存') : null,
          h('div', { style: { flex: '1 1 auto' } }),
          preview !== null
            ? h('span', {
              style: {
                font,
                fontSize: 11,
                color: preview.truncated ? COLORS.warn : COLORS.faint,
              },
            }, `注入约 ${preview.chars} 字符${preview.truncated ? '（会截断）' : ''} · 设定命中 ${preview.loreSelected ?? 0}/${preview.loreTotal ?? 0}`)
            : null,
          !isNew && !isDraftCard
            ? h('button', {
              type: 'button',
              disabled: saving,
              style: buttonStyle('ghost'),
              onClick: openHistory,
            }, '时间线')
            : null,
          !isNew && !isDraftCard
            ? h('button', {
              type: 'button',
              disabled: saving,
              style: buttonStyle('ghost'),
              onClick: () => runEnrich(null),
            }, savingKind === 'enrich' ? '补全中…' : '联网补全')
            : null,
          savingKind === 'enrich'
            ? h('button', {
              type: 'button',
              style: buttonStyle('ghost'),
              onClick: () => enrichAbort.current?.abort(),
            }, '取消')
            : null,
          h('button', { type: 'button', disabled: saving, style: buttonStyle('primary'), onClick: save },
            savingKind === 'save' ? '保存中…' : isNew ? '创建' : isDraftCard ? '保存草稿' : '保存')),

        historyOpen && !isDraftCard
          ? h(TimelinePanel, { timeline, onClose: () => setHistoryOpen(false), onRestore: restoreVersion, onDecide: decideGrowth })
          : null,

        workAsk
          ? h('div', {
            style: {
              display: 'flex',
              gap: 8,
              alignItems: 'center',
              flexWrap: 'wrap',
              padding: '8px 10px',
              border: `1px solid ${COLORS.border}`,
              borderRadius: 8,
              background: COLORS.layer2,
            },
          },
          h('span', { style: { font, fontSize: 12, color: COLORS.muted } }, '这张卡出自哪部作品？'),
          h('input', {
            value: workInput,
            autoFocus: true,
            placeholder: '例如：学园偶像大师',
            onChange: (event) => setWorkInput(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter' && workInput.trim().length > 0) runEnrich(workInput.trim());
            },
            style: { ...inputStyle(), flex: '1 1 220px', width: 'auto' },
          }),
          h('button', {
            type: 'button',
            disabled: saving || workInput.trim().length === 0,
            style: buttonStyle('primary'),
            onClick: () => runEnrich(workInput.trim()),
          }, '用这个作品补全'),
          h('button', {
            type: 'button',
            style: buttonStyle('ghost'),
            onClick: () => setWorkAsk(false),
          }, '取消'))
          : null,

        error !== null ? errorBox(error) : null,

        h('div', { style: { display: 'flex', gap: 16, alignItems: 'flex-start', flexWrap: 'wrap' } },
          h('div', { style: { flex: '1 1 420px', minWidth: 320, display: 'flex', flexDirection: 'column', gap: 10 } },
            h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap' } },
              h('div', { style: { flex: '1 1 200px' } }, field('名字', h('input', {
                value: draft.name,
                onChange: (event) => patchDraft({ name: event.target.value }),
                style: inputStyle(),
              }))),
              h('div', { style: { flex: '2 1 260px' } }, field('一句话描述', h('input', {
                value: draft.description,
                onChange: (event) => patchDraft({ description: event.target.value }),
                style: inputStyle(),
              })))),
            field('标签（用逗号分隔）', h('input', {
              value: draft.tags,
              onChange: (event) => patchDraft({ tags: event.target.value }),
              style: inputStyle(),
            })),
            ...SECTION_FIELDS.map(([key, title, rows, hint]) => field(title, h('textarea', {
              value: draft.sections[key] ?? '',
              rows,
              placeholder: hint,
              onChange: (event) => patchSection(key, event.target.value),
              style: { ...inputStyle(), resize: 'vertical', lineHeight: 1.6 },
            }))),
            !isNew && !isDraftCard ? h(CardUserFields, { cardId }) : null,
            !isNew && !isDraftCard ? h(PortraitFields, { cardId }) : null,
            !isNew && !isDraftCard ? h(VoiceFields, { cardId, sample: (greetings[0] || `你好，我是${draft.name}。`).slice(0, 80) }) : null,
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                h('span', { style: { font, fontSize: 12, color: COLORS.muted } },
                  `设定条目（关键词命中时才注入；共 ${draft.lore.length} 条）`),
                h('div', { style: { flex: '1 1 auto' } }),
                h('button', { type: 'button', style: buttonStyle('ghost'), onClick: addLore }, '＋ 添加条目')),
              draft.lore.length === 0
                ? h('div', { style: { font, fontSize: 11, color: COLORS.faint } },
                  '设定条目是可选的：常驻条目每轮注入，关键词条目在最近几轮对话里命中关键词时才注入（范围在设置里调）。')
                : loreRows(draft.lore, patchLore, removeLore)),

            (Array.isArray(draft.sources) && draft.sources.length > 0)
              ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, borderTop: `1px solid ${COLORS.border}`, paddingTop: 10 } },
                h('div', { style: { font, fontSize: 12, color: COLORS.muted } },
                  `来源（${draft.sources.length}）${draft.source?.work ? ` · 作品：${draft.source.work}` : ''}`),
                ...draft.sources.map((source, index) => h('a', {
                  key: index,
                  href: source.url,
                  target: '_blank',
                  rel: 'noreferrer',
                  style: { font, fontSize: 11, color: COLORS.text, wordBreak: 'break-all' },
                }, source.title ? `${source.title} — ${source.url}` : source.url)))
              : null,

            h('div', { style: { display: 'flex', gap: 14, flexWrap: 'wrap' } },
              field('示例对话', h('select', {
                value: draft.options.examples,
                onChange: (event) => patchDraft({ options: { ...draft.options, examples: event.target.value } }),
                style: inputStyle(),
              },
              h('option', { value: 'always' }, '每轮都带（推荐）'),
              h('option', { value: 'once' }, '只在会话第一轮带'),
              h('option', { value: 'off' }, '不带'))),
              field('开场白用法', h('select', {
                value: draft.options.opening,
                onChange: (event) => patchDraft({ options: { ...draft.options, opening: event.target.value } }),
                style: inputStyle(),
              },
              h('option', { value: 'first' }, '新对话第一句由角色说出'),
              h('option', { value: 'context' }, '只作语气参考'),
              h('option', { value: 'off' }, '不带'))),
              greetings.length > 1
                ? field('用哪个开场白', h('select', {
                  value: String(draft.options.greeting ?? 0),
                  onChange: (event) => patchDraft({ options: { ...draft.options, greeting: Number(event.target.value) } }),
                  style: inputStyle(),
                },
                ...greetings.map((text, index) => h('option', { key: index, value: String(index) },
                  `${index + 1}. ${text.replace(/\s+/g, ' ').slice(0, 18)}${text.length > 18 ? '…' : ''}`)),
                h('option', { value: '-1' }, '每个对话随机')))
                : null,
              h('div', { style: { display: 'flex', alignItems: 'flex-end' } },
                h('button', {
                  type: 'button',
                  style: buttonStyle('ghost'),
                  onClick: async () => {
                    const choice = Number(draft.options.greeting ?? 0);
                    const text = greetings[choice >= 0 ? Math.min(choice, greetings.length - 1) : 0] ?? '';
                    if (text.length === 0) {
                      setError('这张卡还没有开场白');
                      return;
                    }
                    try {
                      await navigator.clipboard.writeText(text);
                      toast('开场白已复制');
                    } catch {
                      setError('复制失败：浏览器不允许写剪贴板');
                    }
                  },
                }, '复制开场白')))),

          h('div', { style: { flex: '1 1 300px', minWidth: 260, position: 'sticky', top: 12, display: 'flex', flexDirection: 'column', gap: 8 } },
            h('div', { style: { font, fontSize: 12, color: COLORS.muted } }, '模型实际收到的样子'),
            h('input', {
              value: simulate,
              placeholder: '模拟一条用户消息，预览关键词命中（可留空）',
              onChange: (event) => setSimulate(event.target.value),
              style: inputStyle(),
            }),
            h('pre', {
              style: {
                font: '12px/1.6 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                color: COLORS.text,
                background: COLORS.layer2,
                border: `1px solid ${COLORS.border}`,
                borderRadius: 8,
                padding: 10,
                margin: 0,
                maxHeight: 520,
                overflow: 'auto',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              },
            }, preview?.text ?? '预览生成中…'))));
    }

    function SettingsCard(props) {
      const { card, isLogin, busy, onEdit, onExport, onDelete, onMount, selected, onToggleSelect } = props;
      return h('div', {
        style: {
          border: `1px solid ${isLogin ? COLORS.borderStrong : COLORS.border}`,
          borderRadius: 8,
          padding: 12,
          background: COLORS.layer,
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          minWidth: 230,
          flex: '1 1 230px',
          boxSizing: 'border-box',
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
        h('input', {
          type: 'checkbox',
          checked: selected === true,
          onChange: () => onToggleSelect?.(card.id),
          title: '选择这张卡',
        }),
        avatarCircle(card.name, 30, card.avatar),
        h('span', { style: { font, fontWeight: 600, color: COLORS.text } }, card.name),
        isLogin ? smallLabel('已挂载', COLORS.success) : null),
      card.description ? h('div', { style: { font, fontSize: 12, color: COLORS.muted } }, card.description) : null,
      h('div', { style: { display: 'flex', gap: 4, flexWrap: 'wrap' } },
        (card.tags ?? []).map((tag) => h(React.Fragment, { key: tag }, smallLabel(tag))),
        smallLabel(`用过 ${card.activations ?? 0} 次`),
        card.loreCount > 0 ? smallLabel(`设定 ${card.loreCount} 条`, COLORS.warn) : null),
      card.updatedAt
        ? h('div', { style: { font, fontSize: 11, color: COLORS.faint } },
          `修改于 ${new Date(card.updatedAt).toLocaleString()}`)
        : null,
      h('div', { style: { display: 'flex', gap: 4, marginTop: 'auto', paddingTop: 2, alignItems: 'center', flexWrap: 'wrap', rowGap: 6 } },
        isLogin
          ? h('span', { style: { font, fontSize: 12, color: COLORS.success, padding: '4px 2px' } }, '当前挂载中')
          : h('button', {
            type: 'button',
            disabled: busy,
            style: buttonStyle('primary'),
            onClick: () => onMount(card),
          }, '挂载'),
        h('button', {
          type: 'button',
          style: { ...buttonStyle('ghost'), padding: '4px 6px' },
          onClick: () => onEdit(card.id),
        }, '编辑'),
        h(ExportMenu, { disabled: busy, onPick: (format) => onExport(card, format) }),
        h('button', {
          type: 'button',
          disabled: busy,
          style: { ...buttonStyle('danger'), marginLeft: 'auto', flex: '0 0 auto' },
          onClick: () => onDelete(card),
        }, '删除')));
    }

    const EXPORT_FORMATS = [['share', '分享包（卡 + 头像 + 立绘 + 世界书）'], ['png', '酒馆角色卡 PNG'], ['json', '酒馆 JSON（V2）'], ['markdown', 'Markdown 卡']];

    /**
     * A small 「导出」 button with its own menu. A native select sizes itself
     * to the longest option and inherits the host's form styling, which pushed
     * the tile's buttons onto two rows.
     */
    function ExportMenu(props) {
      const { disabled, onPick } = props;
      const [open, setOpen] = React.useState(false);
      React.useEffect(() => {
        if (!open) return undefined;
        const close = () => setOpen(false);
        const onKey = (event) => { if (event.key === 'Escape') setOpen(false); };
        window.addEventListener('click', close);
        window.addEventListener('keydown', onKey);
        return () => {
          window.removeEventListener('click', close);
          window.removeEventListener('keydown', onKey);
        };
      }, [open]);
      return h('span', { style: { position: 'relative', flex: '0 0 auto' } },
        h('button', {
          type: 'button',
          disabled,
          title: '导出这张卡',
          'aria-haspopup': 'menu',
          'aria-expanded': open,
          style: { ...buttonStyle('ghost'), padding: '4px 6px' },
          onClick: (event) => {
            event.stopPropagation();
            setOpen(!open);
          },
        }, '导出 ▾'),
        open
          ? h('div', {
            role: 'menu',
            style: {
              position: 'absolute', left: 0, bottom: 'calc(100% + 4px)', zIndex: 20, minWidth: 150,
              background: COLORS.surface, border: `1px solid ${COLORS.border}`, borderRadius: 8,
              boxShadow: '0 6px 20px rgba(0,0,0,0.14)', padding: 4, display: 'flex', flexDirection: 'column',
            },
          }, ...EXPORT_FORMATS.map(([format, label]) => h('button', {
            key: format,
            type: 'button',
            role: 'menuitem',
            style: { ...buttonStyle('ghost'), textAlign: 'left', color: COLORS.text, whiteSpace: 'nowrap' },
            onClick: () => {
              setOpen(false);
              onPick(format);
            },
          }, label)))
          : null);
    }

    // ---------------------------------------------------------------------
    // Client plugin entry
    // ---------------------------------------------------------------------

    return {
      inject: ['slots', 'layout'],
      apply(ctx) {
        layoutApi = ctx.get('layout') ?? null;
        clientCtx = ctx;

        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'dsh-persona-status',
          order: 200,
          inject: (sessionId) => ({ sessionId }),
        }, PersonaStatusChip));

        // Compact mount/unmount panel opened from the composer chip.
        ctx.slots.inject('shell.overlay', () => {
          try {
            return ctx.slots.register({
              name: 'shell.overlay',
              id: 'dsh-persona-quick',
              order: 500,
            }, QuickMountPanel);
          } catch (error) {
            console.warn('[dsh-persona] could not register the quick mount panel:', error);
            return () => {};
          }
        });

        ctx.slots.inject('conversation.chat.assistant-actions', () => {
          try {
            return ctx.slots.register({
              name: 'conversation.chat.assistant-actions',
              id: 'dsh-persona-voice',
              order: 25,
            }, VoiceAction);
          } catch (error) {
            console.warn('[dsh-persona] could not register the read-aloud action:', error);
            return () => {};
          }
        });

        ctx.slots.inject('shell.overlay', () => {
          try {
            return ctx.slots.register({
              name: 'shell.overlay',
              id: 'dsh-persona-portraits',
              order: 480,
            }, PortraitOverlay);
          } catch (error) {
            console.warn('[dsh-persona] could not register the portrait overlay:', error);
            return () => {};
          }
        });

        // The single persona hub: login, cards, editor, preview and drafts.
        // Guarded so a slot-contract change can never take the status chip down.
        ctx.slots.inject('main', () => {
          try {
            return ctx.slots.register({ name: 'main', key: PANEL_ID }, PersonaPage);
          } catch (error) {
            console.warn('[dsh-persona] could not register the persona page:', error);
            return () => {};
          }
        });

        ctx.slots.inject('sidebar.panellist', () => {
          try {
            return ctx.slots.register({
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 10,
              label: () => '人格',
            }, PersonaPanelIcon);
          } catch (error) {
            console.warn('[dsh-persona] could not register the sidebar entry:', error);
            return () => {};
          }
        });
      },
    };
  },
});
