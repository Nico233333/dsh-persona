/**
 * dsh-persona — Client half.
 *
 * Registers two surfaces on the Harness Web UI:
 *   - `conversation.input.left`  a read-only status chip: who is mounted,
 *   - `main` + `sidebar.panellist` the persona hub (login / cards / editor /
 *     preview / drafts). There is no settings-section copy: this page is the
 *     single entry point.
 *
 * Login is one global state and lives only on the login page. Chat windows show
 * the current persona but never offer a switch: that was the point of retiring
 * the old drawer and the per-session overrides.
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
      tab: 'cards',
    };
    let inflight = null;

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

    function useStore() {
      return React.useSyncExternalStore(subscribe, getSnapshot);
    }

    function toast(message) {
      patch({ toast: { message, at: Date.now() } });
      setTimeout(() => {
        if (snapshot.toast?.message === message) patch({ toast: null });
      }, 3000);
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
      patch({ loading: true, error: null, sessionId: sessionId ?? null });
      inflight = (async () => {
        const response = await fetch(stateUrl(sessionId), { cache: 'no-store', credentials: 'same-origin' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (data?.ok !== true) throw new Error(data?.error ?? 'state-load-failed');
        patch({ data, loading: false, error: null });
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
          body: JSON.stringify({ action, ...(extra ?? {}) }),
        });
        const data = await response.json();
        if (!response.ok || data?.ok !== true) throw new Error(data?.error ?? `HTTP ${response.status}`);
        patch({ data, busy: null, error: null });
        return data;
      } catch (error) {
        patch({ busy: null, error: String(error?.message ?? error) });
        return null;
      }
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

    function initials(name) {
      const text = String(name ?? '').trim();
      if (text.length === 0) return '人';
      return text.slice(0, 1).toUpperCase();
    }

    function avatarCircle(name, size) {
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
      return state.toast
        ? h('span', { style: { font, fontSize: 12, color: COLORS.success } }, state.toast.message)
        : null;
    }

    // ---------------------------------------------------------------------
    // Composer status chip (read-only)
    // ---------------------------------------------------------------------

    function PersonaStatusChip(props) {
      const state = useStore();
      const sessionId = props?.sessionId ?? null;

      React.useEffect(() => {
        if (typeof sessionId === 'string') void loadState(sessionId);
      }, [sessionId]);

      const data = state.data;
      const inherited = data?.inherited !== false;
      const login = data?.login ?? null;
      const label = inherited === false ? '不继承' : login?.name ?? '未挂载';
      const title = inherited === false
        ? '子会话不继承人格；挂载状态在左侧「人格」页管理'
        : login === null
          ? '当前未挂载人格 — 到左侧「人格」页输入一个人格'
          : `当前挂载：${login.name}（在左侧「人格」页管理）`;

      return h('span', {
        title,
        'aria-label': title,
        style: {
          font,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          maxWidth: 168,
          padding: '3px 8px',
          borderRadius: 999,
          border: `1px solid ${COLORS.border}`,
          color: login === null ? COLORS.muted : COLORS.text,
          cursor: 'default',
          userSelect: 'none',
          opacity: state.loading && data === null ? 0.6 : 1,
        },
      },
      avatarCircle(inherited === false ? '禁' : login?.name ?? '空', 18),
      h('span', {
        style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 },
      }, label));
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
        return null;
      } catch (error) {
        patch({ busy: null });
        return String(error?.message ?? error);
      }
    }

    function LoginInput(props) {
      const { cards, submit } = props;
      const [text, setText] = React.useState('');
      const [error, setError] = React.useState(null);
      const [pending, setPending] = React.useState(false);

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
          if (message !== null) setError(message);
          else setText('');
        });
      };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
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

    function LoginHero(props) {
      const { login, loginAt, busy, onLogout } = props;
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

      React.useEffect(() => {
        void loadState(null);
      }, []);

      const data = state.data;
      const busy = state.busy !== null;
      const login = data?.login ?? null;
      const cards = Array.isArray(data?.cards) ? data.cards : [];
      const drafts = Array.isArray(data?.drafts) ? data.drafts : [];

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

      if (editing !== null) {
        return h('div', { style: pageStyle },
          h('div', { style: containerStyle },
            h(CardEditor, {
              cardId: editing,
              onClose: (saved) => {
                setEditing(null);
                if (saved === true) void loadState(null);
              },
            })));
      }

      return h('div', { style: pageStyle },
        h('div', { style: containerStyle },
          h('div', { style: { display: 'flex', alignItems: 'flex-end', gap: 12, flexWrap: 'wrap' } },
            h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
              h('div', { style: { font, fontSize: 21, fontWeight: 650, letterSpacing: 0.2 } }, '人格'),
              h('div', { style: { font, fontSize: 12, color: COLORS.muted, marginTop: 4 } },
                '登录、卡片、预览、草稿都在这里；其它地方不再提供人格入口。')),
            state.loading && data === null ? h('span', { style: { font, fontSize: 12, color: COLORS.muted } }, '读取中…') : null,
            toastLine(state)),

          h('div', {
            style: { display: 'flex', alignItems: 'baseline', borderBottom: `1px solid ${COLORS.border}` },
          },
          tabButton('login', '登录'),
          tabButton('cards', `卡片（${cards.length}）`),
          tabButton('drafts', `草稿（${drafts.length}）`)),

          state.error !== null ? errorBox(`读取失败：${state.error}`) : null,

          tab === 'login'
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
              h(LoginHero, {
                login,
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
              }),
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
            ? (cards.length === 0
              ? h('div', { style: { padding: 20, textAlign: 'center', color: COLORS.muted, fontSize: 13, border: `1px dashed ${COLORS.border}` } },
                '还没有人格卡。到「登录」输入一段人格原文，或在对话里让模型生成草稿。')
              : h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 10 } },
                cards.map((card) => h(SettingsCard, {
                  key: card.id,
                  card,
                  loginId: login?.id ?? null,
                  onEdit: (id) => setEditing(id),
                }))))
            : null,

          tab === 'drafts'
            ? (drafts.length === 0
              ? h('div', { style: { padding: 20, textAlign: 'center', color: COLORS.muted, fontSize: 13, border: `1px dashed ${COLORS.border}` } },
                '草稿箱是空的。在对话里贴一段人设（或上传角色卡/图片），让模型调用 persona_save_draft 生成草稿。')
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                drafts.map((draft) => draftRow(draft, busy, (draftId) => {
                  void act('loginDraft', { cardId: draftId }).then((result) => {
                    if (result !== null) toast('已保存并挂载');
                  });
                }, (draftId) => {
                  void act('deleteDraft', { cardId: draftId }).then((result) => {
                    if (result !== null) toast('已删除草稿');
                  });
                }))))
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

    function draftRow(draft, busy, onLoginDraft, onDelete) {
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
      ['identity', '身份与背景'],
      ['personality', '性格与行为准则'],
      ['style', '语言风格'],
      ['examples', '示例对话'],
      ['boundaries', '禁忌与边界'],
      ['opening', '开场白'],
    ];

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

    function CardEditor(props) {
      const { cardId, onClose } = props;
      const [draft, setDraft] = React.useState(null);
      const [preview, setPreview] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [saving, setSaving] = React.useState(false);

      React.useEffect(() => {
        let alive = true;
        fetch(`${API}/card?id=${encodeURIComponent(cardId)}`, { cache: 'no-store', credentials: 'same-origin' })
          .then(async (response) => {
            const data = await response.json();
            if (!response.ok || data?.ok !== true) throw new Error(data?.error ?? 'load-failed');
            return data.card;
          })
          .then((card) => {
            if (!alive) return;
            setDraft({
              name: card.name,
              description: card.description ?? '',
              tags: (card.tags ?? []).join('，'),
              sections: { ...(card.sections ?? {}) },
              lore: Array.isArray(card.lore) ? card.lore : [],
              options: { examples: card.options?.examples ?? 'once', opening: card.options?.opening ?? 'context' },
            });
          })
          .catch((caught) => { if (alive) setError(String(caught?.message ?? caught)); });
        return () => { alive = false; };
      }, [cardId]);

      React.useEffect(() => {
        if (draft === null) return undefined;
        const timer = setTimeout(() => {
          void fetch(`${API}/preview`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ card: { name: draft.name, sections: draft.sections, lore: draft.lore, options: draft.options } }),
          })
            .then(async (response) => {
              const data = await response.json();
              if (data?.ok === true) setPreview(data);
            })
            .catch(() => { /* preview is best-effort */ });
        }, 250);
        return () => clearTimeout(timer);
      }, [draft]);

      if (error !== null && draft === null) {
        return h('div', { style: { padding: 16, display: 'flex', flexDirection: 'column', gap: 10 } },
          errorBox(`读取失败：${error}`),
          h('button', { type: 'button', style: buttonStyle('ghost'), onClick: () => onClose(false) }, '返回'));
      }

      if (draft === null) {
        return h('div', { style: { padding: 16, font, fontSize: 12, color: COLORS.muted } }, '读取中…');
      }

      const patchDraft = (next) => setDraft({ ...draft, ...next });
      const patchSection = (key, value) => setDraft({ ...draft, sections: { ...draft.sections, [key]: value } });

      const save = () => {
        setSaving(true);
        setError(null);
        const card = {
          name: draft.name,
          description: draft.description,
          tags: draft.tags.split(/[,，、]/u).map((tag) => tag.trim()).filter((tag) => tag.length > 0),
          sections: draft.sections,
          options: draft.options,
        };
        void act('saveCard', { cardId, card }).then((result) => {
          setSaving(false);
          if (result === null) {
            setError(getSnapshot().error ?? '保存失败');
            return;
          }
          toast('已保存');
          onClose(true);
        });
      };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
          h('button', { type: 'button', style: buttonStyle('ghost'), onClick: () => onClose(false) }, '← 返回'),
          h('span', { style: { font, fontSize: 15, fontWeight: 600 } }, `编辑「${draft.name}」`),
          h('div', { style: { flex: '1 1 auto' } }),
          preview !== null
            ? h('span', {
              style: {
                font,
                fontSize: 11,
                color: preview.truncated ? COLORS.warn : COLORS.faint,
              },
            }, `注入约 ${preview.chars} 字符${preview.truncated ? '（会截断）' : ''}`)
            : null,
          h('button', { type: 'button', disabled: saving, style: buttonStyle('primary'), onClick: save },
            saving ? '保存中…' : '保存')),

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
            ...SECTION_FIELDS.map(([key, title]) => field(title, h('textarea', {
              value: draft.sections[key] ?? '',
              rows: key === 'identity' ? 8 : key === 'personality' ? 8 : 4,
              onChange: (event) => patchSection(key, event.target.value),
              style: { ...inputStyle(), resize: 'vertical', lineHeight: 1.6 },
            }))),
            h('div', { style: { display: 'flex', gap: 14, flexWrap: 'wrap' } },
              field('示例对话注入', h('select', {
                value: draft.options.examples,
                onChange: (event) => patchDraft({ options: { ...draft.options, examples: event.target.value } }),
                style: inputStyle(),
              },
              h('option', { value: 'once' }, '每个会话一次'),
              h('option', { value: 'always' }, '每轮都带'),
              h('option', { value: 'off' }, '不带'))),
              field('开场白', h('select', {
                value: draft.options.opening,
                onChange: (event) => patchDraft({ options: { ...draft.options, opening: event.target.value } }),
                style: inputStyle(),
              },
              h('option', { value: 'context' }, '作为语气参考'),
              h('option', { value: 'off' }, '不带'))))),

          h('div', { style: { flex: '1 1 300px', minWidth: 260, position: 'sticky', top: 12 } },
            h('div', { style: { font, fontSize: 12, color: COLORS.muted, marginBottom: 6 } }, '模型实际收到的样子'),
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
      const { card, loginId, onEdit } = props;
      const isLogin = loginId === card.id;
      return h('div', {
        style: {
          border: `1px solid ${isLogin ? COLORS.borderStrong : COLORS.border}`,
          borderRadius: 8,
          padding: 12,
          background: COLORS.layer,
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          minWidth: 190,
          flex: '1 1 190px',
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
        avatarCircle(card.name, 30),
        h('span', { style: { font, fontWeight: 600, color: COLORS.text } }, card.name),
        isLogin ? smallLabel('已挂载', COLORS.success) : null),
      card.description ? h('div', { style: { font, fontSize: 12, color: COLORS.muted } }, card.description) : null,
      h('div', { style: { display: 'flex', gap: 4, flexWrap: 'wrap' } },
        (card.tags ?? []).map((tag) => smallLabel(tag)),
        smallLabel(`用过 ${card.activations ?? 0} 次`)),
      h('div', { style: { display: 'flex', gap: 6, marginTop: 2 } },
        h('button', {
          type: 'button',
          style: buttonStyle('ghost'),
          onClick: () => onEdit(card.id),
        }, '编辑')));
    }

    // ---------------------------------------------------------------------
    // Client plugin entry
    // ---------------------------------------------------------------------

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'dsh-persona-status',
          order: 200,
          inject: (sessionId) => ({ sessionId }),
        }, PersonaStatusChip));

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
