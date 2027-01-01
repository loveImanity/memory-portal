export function selectionForPage(selectedId, items) {
  return items.some(({cardId}) => cardId === selectedId) ? selectedId : null;
}

function start() {
  const $ = id => document.getElementById(id);
  const text = (tag, value) => Object.assign(document.createElement(tag), {textContent: value});
  const statusText = blocked => (blocked ? '已屏蔽' : '正常');
  const pageSize = 20;
  let projects = [];
  let scope = null;
  let page = 1;
  let query = '';
  let selected = null;
  let items = [];
  let listRequest = 0;
  let detailRequest = 0;
  const pendingActions = new Set();

  async function api(path, method, body) {
    const response = await fetch(`/admin/api/${path}`, {
      method,
      credentials: 'same-origin',
      ...(body === undefined ? {} : {headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)}),
    });
    const {ok, result} = await response.json();
    if (!response.ok || !ok) throw Object.assign(new Error('admin_request_failed'), {status: response.status});
    return result;
  }
  function notice(message = '') { $('notice').textContent = message; }
  function blankDetail(message = '请在左侧选择一条记忆') {
    $('detail').replaceChildren(text('p', message));
  }
  function errorMessage(error) {
    if (error.status === 401) {
      showLogin();
      notice('登录无效或已过期，请登录。');
    } else notice('请求失败，请重试。');
  }
  function renderList() {
    $('cards').replaceChildren(...items.map(item => {
      const row = text('button', `${item.title} · ${statusText(item.blocked)}`);
      row.setAttribute('aria-pressed', String(item.cardId === selected));
      row.onclick = () => {
        selected = item.cardId;
        for (const button of $('cards').querySelectorAll('button')) button.setAttribute('aria-pressed', String(button === row));
        void loadDetail();
      };
      const li = document.createElement('li');
      li.append(row);
      return li;
    }));
  }
  function scopeInput(project) {
    return {teamId: project.teamId, projectId: project.projectId};
  }
  function resetScope(project = null) {
    listRequest++;
    detailRequest++;
    scope = project;
    page = 1;
    selected = null;
    items = [];
    $('page').textContent = '';
    $('prev').disabled = $('next').disabled = true;
    renderList();
    blankDetail();
  }
  function showLogin() {
    resetScope();
    projects = [];
    $('project').replaceChildren();
    $('workspace').hidden = $('logout').hidden = true;
    $('login').hidden = false;
  }
  async function loadProjects() {
    try {
      projects = await api('projects', 'GET');
      $('project').replaceChildren(...projects.map(({teamId, projectId}, i) =>
        Object.assign(text('option', `${teamId} / ${projectId}`), {value: String(i)})));
      $('login').hidden = true;
      $('workspace').hidden = $('logout').hidden = false;
      resetScope(projects[0]);
      if (scope) await loadList();
      else notice('没有可访问的项目。');
    } catch (error) {
      showLogin();
      if (error.status !== 401) errorMessage(error);
    }
  }
  async function loadList() {
    const request = ++listRequest;
    const project = scope;
    if (!project) return;
    const current = () => request === listRequest && scope === project;
    detailRequest++;
    $('cards').replaceChildren();
    $('prev').disabled = $('next').disabled = true;
    blankDetail(selected === null ? undefined : '正在加载当前页…');
    try {
      const result = await api('list', 'POST', {...scopeInput(project), query, status: $('status').value, page, pageSize});
      if (!current()) return;
      items = result.items;
      selected = selectionForPage(selected, items);
      renderList();
      $('page').textContent = `第 ${page} 页 · 共 ${result.total} 条`;
      $('prev').disabled = page === 1;
      $('next').disabled = page * pageSize >= result.total;
      await loadDetail();
    } catch (error) {
      if (!current()) return;
      selected = null;
      blankDetail();
      errorMessage(error);
    }
  }
  async function loadDetail() {
    const request = ++detailRequest;
    const project = scope;
    const cardId = selected;
    if (cardId === null) { blankDetail(); return; }
    const current = () => request === detailRequest && scope === project && selected === cardId;
    blankDetail('正在加载详情…');
    try {
      const detail = await api('detail', 'POST', {...scopeInput(project), cardId});
      if (!current()) return;
      if (!detail) { selected = null; renderList(); blankDetail(); return; }
      const {card, blocked, stateVersion} = detail;
      const body = text('p', card.content);
      body.className = 'body';
      $('detail').replaceChildren(
        text('h2', card.title),
        text('p', `${statusText(blocked)} · 共享范围 ${card.shareScope} · 记录版本 ${card.revision} · 状态版本 ${stateVersion}`),
        body,
      );
      const fields = document.createElement('dl');
      const addField = (label, value) => {
        const field = text('dd', value);
        field.className = 'body';
        fields.append(text('dt', label), field);
      };
      addField('类型', card.kind);
      addField('适用范围', card.applicability);
      if (card.pitfall) {
        for (const [key, label] of [['symptom', '表现'], ['cause', '原因'], ['resolution', '解决方案'], ['verification', '验证方法']]) {
          addField(label, card.pitfall[key]);
        }
      }
      $('detail').append(fields);
      if (card.evidence?.length) {
        const sources = document.createElement('ul');
        for (const entry of card.evidence) {
          sources.append(text('li', [entry.sourceKind, entry.excerpt].filter(Boolean).join(' · ')));
        }
        $('detail').append(text('h3', '证据'), sources);
      }
      if (card.feedbacks?.length) {
        const list = document.createElement('ul');
        for (const fb of card.feedbacks) {
          list.append(text('li', `${fb.verdict} (${fb.basis}) · ${fb.actorType}:${fb.actorId} · ${fb.comment}`));
        }
        $('detail').append(text('h3', '评价记录'), list);
      }
      if (card.relations?.length) {
        const rels = document.createElement('ul');
        for (const rel of card.relations) {
          rels.append(text('li', `${rel.fromId} → ${rel.toId} · ${rel.description}`));
        }
        $('detail').append(text('h3', '关联'), rels);
      }
      if (['contributor', 'reviewer'].includes(project.role)) {
        const button = text('button', blocked ? '取消屏蔽' : '屏蔽');
        button.disabled = pendingActions.has(project);
        button.onclick = () => void toggle(project, cardId, blocked, stateVersion, button);
        $('detail').append(button);

        const form = document.createElement('form');
        const heading = text('h3', '追加人类评价');
        const verdictSelect = document.createElement('select');
        for (const value of ['support', 'partial', 'oppose', 'uncertain', 'verified', 'refuted']) {
          verdictSelect.append(Object.assign(text('option', value), {value}));
        }
        const basisSelect = document.createElement('select');
        for (const value of ['user', 'execution', 'analysis']) {
          basisSelect.append(Object.assign(text('option', value), {value}));
        }
        const commentInput = document.createElement('textarea');
        commentInput.maxLength = 2000;
        commentInput.required = true;
        const submit = text('button', '提交评价');
        submit.disabled = pendingActions.has(project);
        form.onsubmit = event => {
          event.preventDefault();
          void submitFeedback(project, cardId, {
            verdict: verdictSelect.value,
            basis: basisSelect.value,
            comment: commentInput.value,
          }, submit);
        };
        form.append(heading, verdictSelect, basisSelect, commentInput, submit);
        $('detail').append(form);
      }
    } catch (error) {
      if (current()) { blankDetail('无法加载详情。'); errorMessage(error); }
    }
  }
  async function submitFeedback(project, cardId, input, button) {
    if (pendingActions.has(project)) return;
    pendingActions.add(project);
    button.disabled = true;
    let refresh = false;
    try {
      await api('feedback', 'POST', {...scopeInput(project), cardId, ...input, evaluatedAt: Date.now()});
      if (scope === project) { notice('评价已记录。'); refresh = true; }
    } catch (error) {
      if (scope !== project) return;
      errorMessage(error);
    } finally {
      pendingActions.delete(project);
      if (scope === project) {
        if (refresh) await loadList();
        else button.disabled = false;
      }
    }
  }
  async function toggle(project, cardId, blocked, stateVersion, button) {
    if (pendingActions.has(project) || !window.confirm(blocked ? '取消屏蔽后，Agent 可按原有规则读取这条记忆。' : '屏蔽后，Agent 将无法检索或读取这条记忆。')) return;
    pendingActions.add(project);
    button.disabled = true;
    let refresh = false;
    try {
      await api('visibility', 'POST', {...scopeInput(project), cardId, blocked: !blocked, expectedStateVersion: stateVersion});
      if (scope === project) { notice('状态已更新。'); refresh = true; }
    } catch (error) {
      if (scope !== project) return;
      if (error.status === 409) { notice('状态已被其他人修改，已刷新当前页。'); refresh = true; }
      else errorMessage(error);
    } finally {
      pendingActions.delete(project);
      if (scope === project) {
        if (refresh) await loadList();
        else {
          for (const active of $('detail').querySelectorAll('button')) active.disabled = false;
        }
      }
    }
  }
  $('login').onsubmit = async event => {
    event.preventDefault();
    const token = $('token').value;
    $('token').value = '';
    const button = $('login').querySelector('button');
    button.disabled = true;
    notice();
    try { await api('session', 'POST', {token}); await loadProjects(); }
    catch (error) { errorMessage(error); }
    finally { button.disabled = false; }
  };
  $('logout').onclick = async () => {
    try { await api('session', 'DELETE'); showLogin(); notice(); }
    catch (error) { errorMessage(error); }
  };
  $('project').onchange = () => { notice(); resetScope(projects[Number($('project').value)]); void loadList(); };
  $('search').onsubmit = event => { event.preventDefault(); notice(); query = $('query').value; page = 1; void loadList(); };
  $('status').onchange = () => { notice(); page = 1; void loadList(); };
  $('prev').onclick = () => { notice(); page--; void loadList(); };
  $('next').onclick = () => { notice(); page++; void loadList(); };
  void loadProjects();
}

if (typeof document !== 'undefined') start();
