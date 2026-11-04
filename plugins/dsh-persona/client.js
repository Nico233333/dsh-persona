/**
 * dsh-persona — Client half.
 *
 * Registers three surfaces on the Harness Web UI:
 *   - `conversation.input.left`  a compact persona badge that opens the drawer,
 *   - `shell.overlay`            the quick-switch drawer,
 *   - `settings.section`         the persona settings page (cards + drafts).
 *
 * All data comes from the Host half's same-origin route. Text is Chinese for
 * this profile; the plugin metadata ships both zh and en locale files.
 */
window.__ModuleLoader__.load({
  id: 'dsh-persona',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const API = '/api/dsh/persona';
    const ACTION_HEADER = 'x-dsh-persona-action';

    // ---------------------------------------------------------------------
    // Shared module store
    // ---------------------------------------------------------------------

    const listeners = new Set();
    let snapshot = {
      open: false,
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
      }, 3200);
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
      patch({ loading: true, error: null });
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
          body: JSON.stringify({
            action,
            sessionId: snapshot.sessionId ?? undefined,
            ...(extra ?? {}),
          }),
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

    function openDrawer(sessionId) {
      patch({ open: true, sessionId: sessionId ?? null });
      void loadState(sessionId ?? null);
    }

    function closeDrawer() {
      patch({ open: false });
    }

    // ---------------------------------------------------------------------
    // Shared styling helpers
    // ---------------------------------------------------------------------

    const COLORS = {
      text: 'var(--dsw-alias-label-primary, #1f2329)',
      muted: 'var(--dsw-alias-label-secondary, #6b7280)',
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
          fontSize: Math.max(11, Math.round(size * 0.42)),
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
        padding: '3px 8px',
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

    function statusLine(data, inherited) {
      if (data === null) return null;
      if (inherited === false) return '当前会话不继承人格';
      const parts = [];
      if (data.global) parts.push(`全局：${data.global.name}`);
      if (data.session) parts.push(`本会话：${data.session.name}`);
      return parts.length === 0 ? '当前不使用人格' : parts.join(' · ');
    }

    // ---------------------------------------------------------------------
    // Badge in the composer tool row
    // ---------------------------------------------------------------------

    function PersonaBadge(props) {
      const state = useStore();
      const sessionId = props?.sessionId ?? null;

      React.useEffect(() => {
        if (typeof sessionId === 'string') void loadState(sessionId);
      }, [sessionId]);

      const data = state.data;
      const inherited = data?.inherited !== false;
      const effective = data?.effective ?? null;
      const label = inherited === false ? '不继承' : effective?.name ?? '默认';

      return h('button', {
        type: 'button',
        title: '人格 — 点击打开人格面板',
        'aria-label': '打开人格面板',
        onClick: () => openDrawer(sessionId),
        style: {
          font,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          maxWidth: 168,
          padding: '3px 8px',
          borderRadius: 999,
          border: `1px solid ${COLORS.border}`,
          background: 'transparent',
          color: COLORS.text,
          cursor: 'pointer',
          opacity: state.loading && data === null ? 0.6 : 1,
        },
      },
      avatarCircle(inherited === false ? '禁' : effective?.name ?? '默', 18),
      h('span', {
        style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 },
      }, label));
    }

    // ---------------------------------------------------------------------
    // Quick-switch drawer (shell.overlay)
    // ---------------------------------------------------------------------

    function DrawerCard(props) {
      const { card, state, onAction } = props;
      const data = state.data;
      const isSession = data?.session?.id === card.id;
      const isGlobal = data?.global?.id === card.id;
      const inherited = data?.inherited !== false;
      const busy = state.busy !== null;

      const actions = [];
      if (inherited === false) {
        actions.push(h('span', { key: 'disabled', style: { font, fontSize: 11, color: COLORS.muted } }, '不可在本会话启用'));
      } else if (isSession) {
        actions.push(h('button', {
          key: 'clear-session',
          type: 'button',
          disabled: busy,
          style: buttonStyle('ghost'),
          onClick: () => onAction('clearSession'),
        }, '取消本会话覆盖'));
      } else if (isGlobal) {
        actions.push(h('button', {
          key: 'clear-global',
          type: 'button',
          disabled: busy,
          style: buttonStyle('ghost'),
          onClick: () => onAction('clearGlobal'),
        }, '取消全局激活'));
      } else {
        actions.push(h('button', {
          key: 'session',
          type: 'button',
          disabled: busy,
          style: buttonStyle(),
          onClick: () => onAction('setSession', { cardId: card.id }),
        }, '仅本会话'));
        actions.push(h('button', {
          key: 'global',
          type: 'button',
          disabled: busy,
          style: buttonStyle('primary'),
          onClick: () => onAction('setGlobal', { cardId: card.id }),
        }, '设为全局'));
      }

      return h('div', {
        style: {
          display: 'flex',
          alignItems: 'flex-start',
          gap: 10,
          padding: '10px 12px',
          borderRadius: 8,
          border: `1px solid ${isSession || isGlobal ? COLORS.borderStrong : COLORS.border}`,
          background: isSession ? COLORS.layer2 : 'transparent',
        },
      },
      avatarCircle(card.name, 34),
      h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          h('span', { style: { font, fontWeight: 600, color: COLORS.text } }, card.name),
          isSession ? smallLabel('本会话', COLORS.accent) : null,
          isGlobal ? smallLabel('全局', COLORS.success) : null,
          Array.isArray(card.tags) ? card.tags.slice(0, 3).map((tag) => smallLabel(tag)) : null),
        card.description ? h('div', {
          style: { font, fontSize: 12, color: COLORS.muted, marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        }, card.description) : null,
        h('div', { style: { display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' } }, actions)),
      );
    }

    function PersonaDrawer() {
      const state = useStore();

      React.useEffect(() => {
        if (!state.open) return undefined;
        const onKeyDown = (event) => {
          if (event.key === 'Escape') closeDrawer();
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
      }, [state.open]);

      if (!state.open) return null;
      const data = state.data;
      const inherited = data?.inherited !== false;
      const cards = Array.isArray(data?.cards) ? data.cards : [];
      const hasSessionOverride = data?.session !== null && data?.session !== undefined;

      return h('div', {
        style: {
          position: 'fixed',
          inset: 0,
          background: 'rgba(15, 18, 24, 0.22)',
          zIndex: 40,
          pointerEvents: 'auto',
        },
        onClick: closeDrawer,
      },
      h('aside', {
        role: 'dialog',
        'aria-label': '人格面板',
        onClick: (event) => event.stopPropagation(),
        style: {
          position: 'absolute',
          top: 0,
          right: 0,
          bottom: 0,
          width: 380,
          maxWidth: '92vw',
          display: 'flex',
          flexDirection: 'column',
          background: COLORS.surface,
          borderLeft: `1px solid ${COLORS.border}`,
          boxShadow: '-8px 0 24px rgba(0,0,0,0.12)',
          font,
        },
      },
      h('div', {
        style: { padding: '14px 16px', borderBottom: `1px solid ${COLORS.border}`, display: 'flex', alignItems: 'center', gap: 8 },
      },
      h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
        h('div', { style: { font, fontSize: 15, fontWeight: 600, color: COLORS.text } }, '人格'),
        h('div', { style: { font, fontSize: 12, color: COLORS.muted, marginTop: 2 } }, statusLine(data, inherited) ?? '加载中…')),
      h('button', {
        type: 'button',
        onClick: closeDrawer,
        style: { ...buttonStyle('ghost'), fontSize: 16, padding: '2px 8px' },
        'aria-label': '关闭',
      }, '×')),

      state.error !== null ? h('div', {
        style: { margin: '10px 16px 0', padding: '8px 10px', borderRadius: 6, background: 'rgba(217,45,32,0.08)', color: COLORS.danger, font, fontSize: 12 },
      }, `加载失败：${state.error}`) : null,

      h('div', { style: { flex: '1 1 auto', overflowY: 'auto', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8 } },
        cards.length === 0
          ? h('div', { style: { padding: 16, textAlign: 'center', color: COLORS.muted, font } },
            '还没有人格卡。',
            h('div', { style: { marginTop: 6, fontSize: 12 } }, '在对话里贴一段人设，让模型整理成草稿；或直接写一张卡放进 ~/.dsh-persona/personas/。'))
          : cards.map((card) => h(DrawerCard, {
            key: card.id,
            card,
            state,
            onAction: (action, extra) => void act(action, extra),
          }))),

      h('div', {
        style: { padding: '10px 16px 14px', borderTop: `1px solid ${COLORS.border}`, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
      },
      h('button', {
        type: 'button',
        disabled: !hasSessionOverride || state.busy !== null,
        onClick: () => void act('clearSession'),
        style: { ...buttonStyle('ghost'), opacity: hasSessionOverride ? 1 : 0.45 },
      }, '清除本会话覆盖'),
      h('div', { style: { flex: '1 1 auto' } }),
      state.toast ? h('span', { style: { font, fontSize: 12, color: COLORS.success } }, state.toast.message) : null)),
      );
    }

    // ---------------------------------------------------------------------
    // Settings page (settings.section)
    // ---------------------------------------------------------------------

    function SettingsCard(props) {
      const { card, data } = props;
      const isGlobal = data?.global?.id === card.id;
      return h('div', {
        style: {
          border: `1px solid ${isGlobal ? COLORS.borderStrong : COLORS.border}`,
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
        isGlobal ? smallLabel('全局激活中', COLORS.success) : null),
      card.description ? h('div', { style: { font, fontSize: 12, color: COLORS.muted } }, card.description) : null,
      h('div', { style: { display: 'flex', gap: 4, flexWrap: 'wrap' } },
        (card.tags ?? []).map((tag) => smallLabel(tag)),
        smallLabel(`用过 ${card.activations ?? 0} 次`)),
      );
    }

    function DraftRow(props) {
      const { draft, busy, onPromote, onDelete } = props;
      return h('div', {
        style: {
          border: `1px solid ${COLORS.border}`,
          borderRadius: 8,
          padding: '10px 12px',
          display: 'flex',
          gap: 10,
          alignItems: 'center',
          background: COLORS.layer,
        },
      },
      h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          h('span', { style: { font, fontWeight: 600, color: COLORS.text } }, draft.name),
          smallLabel(draft.mode === 'augment' ? '允许补全' : '严格映射', draft.mode === 'augment' ? COLORS.warn : COLORS.muted),
          Array.isArray(draft.inferred) && draft.inferred.length > 0 ? smallLabel(`AI 推断 ${draft.inferred.length} 项`, COLORS.warn) : null),
        h('div', { style: { font, fontSize: 12, color: COLORS.muted, marginTop: 2 } },
          `来源：${draft.source?.origin || draft.source?.type || '对话'} · ${draft.createdAt ? new Date(draft.createdAt).toLocaleString() : ''}`),
        draft.description ? h('div', { style: { font, fontSize: 12, color: COLORS.text, marginTop: 2 } }, draft.description) : null),
      h('div', { style: { display: 'flex', gap: 6, flex: '0 0 auto' } },
        h('button', {
          type: 'button',
          disabled: busy,
          style: buttonStyle('primary'),
          onClick: () => onPromote(draft.id),
        }, '保存为正式卡'),
        h('button', {
          type: 'button',
          disabled: busy,
          style: buttonStyle('danger'),
          onClick: () => onDelete(draft.id),
        }, '删除')),
      );
    }

    function PersonaSettings() {
      const state = useStore();
      const data = state.data;

      React.useEffect(() => {
        void loadState(null);
      }, []);

      const tab = state.tab ?? 'cards';
      const cards = Array.isArray(data?.cards) ? data.cards : [];
      const drafts = Array.isArray(data?.drafts) ? data.drafts : [];
      const busy = state.busy !== null;

      const tabButton = (id, label, count) => h('button', {
        key: id,
        type: 'button',
        onClick: () => patch({ tab: id }),
        style: {
          font,
          fontSize: 13,
          padding: '4px 2px',
          marginRight: 16,
          border: 'none',
          borderBottom: `2px solid ${tab === id ? COLORS.accent : 'transparent'}`,
          background: 'transparent',
          color: tab === id ? COLORS.text : COLORS.muted,
          cursor: 'pointer',
        },
      }, `${label}${count === undefined ? '' : `（${count}）`}`);

      return h('div', { style: { padding: '8px 4px 24px', font, color: COLORS.text, maxWidth: 760 } },
        h('div', {
          style: { display: 'flex', alignItems: 'baseline', gap: 8, paddingBottom: 8, borderBottom: `1px solid ${COLORS.border}` },
        },
        tabButton('cards', '卡片库', cards.length),
        tabButton('drafts', '草稿箱', drafts.length),
        h('div', { style: { flex: '1 1 auto' } }),
        h('span', { style: { font, fontSize: 12, color: COLORS.muted } },
          data?.effective ? `当前：${data.effective.name}（${data.effective.scope === 'session' ? '仅本会话' : '全局'}）` : '当前不使用人格')),

        h('div', { style: { padding: '12px 2px', fontSize: 12, color: COLORS.muted } },
          '切换人格请用聊天输入框左侧的人格按钮，或点击对话中的「人格」面板；这里负责查看与管理卡片。',
          ' 路径：~/.dsh-persona/personas/ 与 ~/.dsh-persona/drafts/。'),

        state.error !== null ? h('div', {
          style: { margin: '4px 0 12px', padding: '8px 10px', borderRadius: 6, background: 'rgba(217,45,32,0.08)', color: COLORS.danger, fontSize: 12 },
        }, `加载失败：${state.error}`) : null,

        tab === 'cards'
          ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 10 } },
            cards.length === 0
              ? h('div', { style: { padding: 16, color: COLORS.muted, fontSize: 13 } }, '还没有人格卡。把一张 .md 卡放进 ~/.dsh-persona/personas/，或在对话里贴一段人设让模型生成草稿。')
              : cards.map((card) => h(SettingsCard, { key: card.id, card, data })))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            drafts.length === 0
              ? h('div', { style: { padding: 16, color: COLORS.muted, fontSize: 13 } },
                '草稿箱是空的。在对话里贴一段人设（或上传角色卡/图片），让模型调用 persona_save_draft 生成草稿，然后回到这里审阅并保存为正式卡。')
              : drafts.map((draft) => h(DraftRow, {
                key: draft.id,
                draft,
                busy,
                onPromote: (id) => void act('promoteDraft', { cardId: id }).then((result) => {
                  if (result !== null) toast('已保存为正式卡');
                }),
                onDelete: (id) => void act('deleteDraft', { cardId: id }).then((result) => {
                  if (result !== null) toast('已删除草稿');
                }),
              }))),
        );
    }

    // ---------------------------------------------------------------------
    // Client plugin entry
    // ---------------------------------------------------------------------

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'dsh-persona-badge',
          order: 200,
          inject: (sessionId) => ({ sessionId }),
        }, PersonaBadge));

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'dsh-persona-drawer',
          order: 500,
        }, PersonaDrawer));

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'dsh-persona',
          order: 25,
          label: () => '人格',
        }, PersonaSettings));
      },
    };
  },
});
