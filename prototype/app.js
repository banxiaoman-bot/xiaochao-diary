const icon = (name, className = '') => `<svg class="${className}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

let tasks = [
  { id: 1, title: '整理本周工作周报', time: '上午已完成', done: true, priority: 'low' },
  { id: 2, title: '给妈妈打个电话', time: '12:30 已完成', done: true, priority: 'low' },
  { id: 3, title: '把方案发给张老师', time: '今天 18:00', done: false, priority: 'high' },
  { id: 4, title: '下班路上买点青菜', time: '今天 19:00', done: false, priority: 'low' },
  { id: 5, title: '睡前阅读 20 分钟', time: '今天 22:00', done: false, priority: 'low' }
];

const entries = {
  5: { title: '午饭后的十分钟', mood: '😊 平静又满足', time: '12月5日 12:20', content: '阳光落在窗台上，给自己冲了一杯热茶。上午的周报写完了，终于可以慢一点。', tags: '工作 · 日常', sharedWith: [] },
  3: { title: '冬天的第一锅汤', mood: '🥰 小小的幸福', time: '12月3日 20:45', content: '下班去买了玉米和排骨，厨房里暖暖的。原来幸福就是一碗热汤的味道。', tags: '柴米油盐', sharedWith: ['阿禾', '妈妈'] },
  1: { title: '给十二月的小目标', mood: '🌱 有点期待', time: '12月1日 22:10', content: '早睡一点点，多走一点点。不用特别厉害，只要比昨天更喜欢自己。', tags: '计划 · 成长', sharedWith: [] }
};
let entryVisibility = 'private';
let entryDraft = null;
let previousModalContent = null;

const backdrop = document.getElementById('modal-backdrop');
const sheet = document.getElementById('modal-sheet');
let toastTimer;
let voiceTimer;

function renderTasks() {
  const list = document.getElementById('today-task-list');
  list.innerHTML = tasks.map(task => `
    <div class="task-item ${task.done ? 'completed' : ''}" data-task="${task.id}">
      <button class="check-button" data-toggle-task="${task.id}" aria-label="${task.done ? '标记未完成' : '标记完成'}：${task.title}">${icon('check')}</button>
      <div class="task-copy"><strong>${escapeHtml(task.title)}</strong><span>${icon('clock')}${escapeHtml(task.time)}</span></div>
      <i class="priority-dot ${task.priority === 'low' ? 'low' : ''}"></i>
      <button class="task-more" data-task-menu="${task.id}" aria-label="任务操作">${icon('more')}</button>
    </div>`).join('');
  const done = tasks.filter(task => task.done).length;
  document.getElementById('done-count').textContent = done;
  document.getElementById('total-count').textContent = tasks.length;
  document.getElementById('task-count-label').textContent = tasks.length;
  document.getElementById('progress-fill').style.width = `${tasks.length ? done / tasks.length * 100 : 0}%`;
  const messages = [
    '写下第一件小事，从今天开始 🌱',
    '好的开始，值得认真记下来 ☀️',
    '已经完成两件小事啦，继续加油 ☀️',
    '一件件完成，今天很有收获 🌿',
    '就差一点点，别忘了犒赏自己 🍵',
    '今天的小计划全部完成，真棒！🎉'
  ];
  document.getElementById('progress-message').textContent = messages[Math.min(done, 5)];
}

function escapeHtml(value) {
  const div = document.createElement('div');
  div.textContent = value;
  return div.innerHTML;
}

function navigate(page) {
  document.querySelectorAll('.page').forEach(el => el.classList.toggle('active', el.id === `page-${page}`));
  document.querySelectorAll('.nav-item').forEach(el => el.classList.toggle('active', el.dataset.nav === page));
  document.getElementById('app-content').scrollTop = 0;
}

function openModal(content) {
  sheet.innerHTML = content;
  backdrop.hidden = false;
  document.body.style.overflow = 'hidden';
  setTimeout(() => sheet.querySelector('input, textarea, button')?.focus(), 60);
}

function closeModal() {
  clearTimeout(voiceTimer);
  backdrop.hidden = true;
  sheet.innerHTML = '';
  document.body.style.overflow = '';
  previousModalContent = null;
}

function restorePreviousModal() {
  if (!previousModalContent) { closeModal(); return; }
  sheet.innerHTML = previousModalContent;
  previousModalContent = null;
  bindEntryForm();
}

function modalHeader(title) {
  return `<div class="modal-top"><h2 id="modal-title">${title}</h2><button class="close-button" data-close aria-label="关闭">${icon('close')}</button></div>`;
}

function showToast(message) {
  const toast = document.getElementById('toast');
  toast.querySelector('span').textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2300);
}

function showTaskForm() {
  openModal(`${modalHeader('安排一件小事')}
    <form id="task-form">
      <label class="form-field"><span>要做什么？</span><input name="title" required maxlength="60" placeholder="例如：给妈妈打个电话"></label>
      <div class="form-row"><label class="form-field"><span>计划日期</span><select name="date"><option>今天 · 12月5日</option><option>明天 · 12月6日</option></select></label><label class="form-field"><span>截止时间</span><input name="time" type="time" value="18:00"></label></div>
      <label class="form-field"><span>提前提醒</span><select name="reminder"><option>提前 15 分钟</option><option>提前 30 分钟</option><option>不提醒</option></select></label>
      <label class="form-field"><span>优先级</span><select name="priority"><option value="low">普通 · 慢慢来</option><option value="high">重要 · 优先完成</option></select></label>
      <button class="primary-button" type="submit">${icon('plus')}添加到今日计划</button>
    </form>`);
  document.getElementById('task-form').addEventListener('submit', event => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const title = data.get('title').trim();
    if (!title) return;
    tasks.push({ id: Date.now(), title, time: `${data.get('date').startsWith('明天') ? '明天' : '今天'} ${data.get('time')}`, done: false, priority: data.get('priority') });
    renderTasks();
    closeModal();
    navigate('today');
    showToast('小事已安排，到时提醒你');
  });
}

function showEntryForm() {
  const draft = entryDraft || { title: '', content: '' };
  entryVisibility = entryDraft?.visibility || 'private';
  openModal(`${modalHeader('写一则小日记')}
    <form id="entry-form">
      <label class="form-field"><span>给这一刻起个名字（可选）</span><input name="title" maxlength="40" placeholder="今天的小美好" value="${escapeHtml(draft.title)}"></label>
      <label class="form-field"><span>今天发生了什么？</span><textarea name="content" required placeholder="一顿热气腾腾的饭，一句想说的话，一个普通却珍贵的瞬间……">${escapeHtml(draft.content)}</textarea></label>
      <div class="autosave-status" id="autosave-status">${icon('check')}<span>输入后自动保存草稿，仅自己可见</span></div>
      <div class="attachment-heading"><span>图片 <small>最多9张</small></span><button type="button" id="choose-images">${icon('image')}添加图片</button></div>
      <input id="image-input" type="file" accept="image/*" multiple hidden>
      <div class="image-grid" id="image-grid"></div>
      <p class="attachment-hint">支持 JPG、PNG 等常见图片，可预览、排序和删除。</p>
      <span class="form-field"><span>此刻的心情</span></span>
      <div class="mood-options">${['😊', '🥰', '🌱', '🥱', '🌧️'].map(mood => `<button type="button" class="${(draft.mood || '😊') === mood ? 'selected' : ''}">${mood}</button>`).join('')}</div>
      <button class="privacy-select visibility-setting ${entryVisibility === 'shared' ? 'is-shared' : ''}" type="button" data-action="entry-visibility" id="entry-visibility-button">${icon(entryVisibility === 'private' ? 'lock' : 'users')}<span><strong>谁可以看：${entryVisibility === 'private' ? '仅自己可见' : '分享给指定的人'}</strong><small>保存不会自动分享</small></span>${icon('chevron')}</button>
      <button class="primary-button" type="submit">${icon('check')}珍藏这一刻</button>
    </form>`);
  bindEntryForm();
}

function bindEntryForm() {
  const form = document.getElementById('entry-form');
  renderDraftImages();
  form.addEventListener('input', saveEntryDraft);
  document.querySelectorAll('.mood-options button').forEach(button => button.addEventListener('click', () => {
    document.querySelectorAll('.mood-options button').forEach(el => el.classList.remove('selected'));
    button.classList.add('selected');
    saveEntryDraft();
  }));
  document.getElementById('choose-images').addEventListener('click', () => document.getElementById('image-input').click());
  document.getElementById('image-input').addEventListener('change', addDraftImages);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const content = new FormData(event.currentTarget).get('content').trim();
    if (!content) return;
    const title = new FormData(event.currentTarget).get('title').trim();
    entryDraft.title = title;
    entryDraft.content = content;
    entryDraft.updatedAt = Date.now();
    saveEntryDraft();
    if (entryVisibility === 'shared') {
      showNewEntryShare(title || '今天的小美好');
    } else {
      entryDraft = null;
      localStorage.removeItem('xiaochao-entry-draft');
      updateDraftEntry();
      closeModal();
      showToast('私密日记已保存，只有你能看见');
    }
  });
}

function saveEntryDraft() {
  const form = document.getElementById('entry-form');
  if (!form) return;
  const data = new FormData(form);
  entryDraft = {
    title: data.get('title').trim(),
    content: data.get('content').trim(),
    mood: document.querySelector('.mood-options .selected')?.textContent || '😊',
    visibility: entryVisibility,
    images: entryDraft?.images || [],
    updatedAt: Date.now()
  };
  try {
    localStorage.setItem('xiaochao-entry-draft', JSON.stringify(entryDraft));
    const status = document.getElementById('autosave-status');
    if (status) status.innerHTML = `${icon('check')}<span>已自动保存 · ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}</span>`;
    updateDraftEntry();
  } catch (error) {
    showToast('本机存储空间不足，请删除部分草稿图片');
  }
}

function updateDraftEntry() {
  const status = document.getElementById('draft-profile-status');
  if (status) status.textContent = entryDraft ? '有一篇未完成的日记，点击继续' : '暂时没有未完成的日记';
}

async function addDraftImages(event) {
  const files = [...event.target.files];
  const remaining = 9 - (entryDraft?.images?.length || 0);
  if (files.length > remaining) showToast('每篇最多添加9张图片');
  for (const file of files.slice(0, Math.max(0, remaining))) {
    if (!file.type.startsWith('image/')) continue;
    try {
      const data = await resizeImage(file);
      entryDraft = entryDraft || { title: '', content: '', images: [] };
      entryDraft.images = entryDraft.images || [];
      entryDraft.images.push({ id: Date.now() + Math.random(), name: file.name, data });
      renderDraftImages();
      saveEntryDraft();
    } catch (error) {
      showToast('这张图片暂时无法读取，请换一张试试');
    }
  }
  event.target.value = '';
}

function resizeImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => {
      const image = new Image();
      image.onerror = reject;
      image.onload = () => {
        const scale = Math.min(1, 1200 / Math.max(image.width, image.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(image.width * scale);
        canvas.height = Math.round(image.height * scale);
        canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', .82));
      };
      image.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function renderDraftImages() {
  const grid = document.getElementById('image-grid');
  if (!grid) return;
  const images = entryDraft?.images || [];
  grid.innerHTML = images.map((image, index) => `<div class="draft-image"><img src="${image.data}" alt="${escapeHtml(image.name)}"><span>${index + 1}</span><button type="button" data-remove-image="${image.id}" aria-label="删除第${index + 1}张图片">${icon('close')}</button><div><button type="button" data-move-image="${index}" data-direction="-1" ${index === 0 ? 'disabled' : ''} aria-label="图片前移">←</button><button type="button" data-preview-image="${image.id}" aria-label="预览图片">预览</button><button type="button" data-move-image="${index}" data-direction="1" ${index === images.length - 1 ? 'disabled' : ''} aria-label="图片后移">→</button></div></div>`).join('');
}

function moveDraftImage(index, direction) {
  const images = entryDraft?.images || [];
  const target = index + direction;
  if (target < 0 || target >= images.length) return;
  [images[index], images[target]] = [images[target], images[index]];
  renderDraftImages();
  saveEntryDraft();
}

function showImagePreview(id) {
  const image = entryDraft?.images?.find(item => String(item.id) === id);
  if (!image) return;
  const preview = document.createElement('div');
  preview.className = 'image-preview-backdrop';
  preview.innerHTML = `<button aria-label="关闭图片预览">${icon('close')}</button><img src="${image.data}" alt="${escapeHtml(image.name)}"><p>${escapeHtml(image.name)}</p>`;
  preview.addEventListener('click', () => preview.remove());
  document.body.appendChild(preview);
}

function showDraftBox() {
  const hasDraft = entryDraft && (entryDraft.title || entryDraft.content || entryDraft.images?.length);
  openModal(`${modalHeader('草稿箱')}
    ${hasDraft ? `<button class="draft-card" data-action="write-entry"><span class="draft-card-icon">${icon('book')}</span><span><strong>${escapeHtml(entryDraft.title || '未命名的小日子')}</strong><p>${escapeHtml(entryDraft.content || '还没有写下正文，可以回去慢慢补。')}</p><small>${entryDraft.images?.length || 0} 张图片 · 已保存在本机</small></span>${icon('chevron')}</button><button class="primary-button" data-action="write-entry">继续写这篇日记</button><button class="secondary-button revoke-button" id="delete-draft">删除草稿</button>` : `<div class="draft-empty">${icon('book')}<h3>还没有草稿</h3><p>没写完的日记会自动放在这里，<br>下次再来慢慢写。</p></div><button class="primary-button" data-action="write-entry">写一篇新日记</button>`}
    <p class="form-footnote">原型草稿仅保存在当前浏览器；正式版将提供本机与加密云端同步选项。</p>`);
  document.getElementById('delete-draft')?.addEventListener('click', () => {
    localStorage.removeItem('xiaochao-entry-draft');
    entryDraft = null;
    updateDraftEntry();
    closeModal();
    showToast('草稿已删除');
  });
}

function showEntryVisibility() {
  previousModalContent = sheet.innerHTML;
  sheet.innerHTML = `${modalHeader('谁可以看这篇日记？')}
    <div class="visibility-options">
      <button class="visibility-option ${entryVisibility === 'private' ? 'selected' : ''}" data-select-visibility="private"><span class="option-icon">${icon('lock')}</span><span><strong>仅自己可见</strong><small>这是只属于你的小秘密</small></span><i>${icon('check')}</i></button>
      <button class="visibility-option ${entryVisibility === 'shared' ? 'selected' : ''}" data-select-visibility="shared"><span class="option-icon warm">${icon('users')}</span><span><strong>分享给指定的人</strong><small>只有你邀请的朋友才能查看</small></span><i>${icon('check')}</i></button>
    </div>
    <p class="form-footnote">无论选择哪种方式，点击保存都不会直接发送给好友。</p>`;
}

function updateEntryVisibility(visibility) {
  entryVisibility = visibility;
  restorePreviousModal();
  saveEntryDraft();
  const button = document.getElementById('entry-visibility-button');
  if (!button) return;
  button.classList.toggle('is-shared', visibility === 'shared');
  button.innerHTML = `${icon(visibility === 'private' ? 'lock' : 'users')}<span><strong>谁可以看：${visibility === 'private' ? '仅自己可见' : '分享给指定的人'}</strong><small>保存不会自动分享</small></span>${icon('chevron')}`;
}

function showNewEntryShare(title) {
  previousModalContent = sheet.innerHTML;
  sheet.innerHTML = `${modalHeader('选择要分享的朋友')}
    <div class="share-entry-preview"><span>即将分享</span><h3>${escapeHtml(title)}</h3><p>正文、${entryDraft?.images?.length || 0} 张图片、心情和标签将包含在分享中</p></div>
    <div class="friend-list">
      <label class="friend-option"><input type="checkbox" name="friend" value="阿禾"><span class="friend-avatar">禾</span><span><strong>阿禾</strong><small>只想和你分享这一刻</small></span><i>${icon('check')}</i></label>
      <label class="friend-option"><input type="checkbox" name="friend" value="妈妈"><span class="friend-avatar warm">妈</span><span><strong>妈妈</strong><small>家人也要好好分享生活</small></span><i>${icon('check')}</i></label>
    </div>
    <div class="share-safety">${icon('shield')}朋友只能查看，不能修改；你可以随时取消分享。</div>
    <button class="primary-button" id="confirm-new-share">${icon('share')}确认并模拟分享</button>
    <button class="secondary-button" id="return-to-entry">先不分享，返回修改</button>`;
  document.getElementById('return-to-entry').addEventListener('click', restorePreviousModal);
  document.getElementById('confirm-new-share').addEventListener('click', () => {
    const selected = [...document.querySelectorAll('input[name="friend"]:checked')];
    if (!selected.length) { showToast('先选择一位想分享的朋友'); return; }
    closeModal();
    entryDraft = null;
    localStorage.removeItem('xiaochao-entry-draft');
    updateDraftEntry();
    showToast(`已分享给${selected.map(item => item.value).join('、')}，可随时撤回`);
  });
}

function showEntryDetail(id) {
  const entry = entries[id];
  const shared = entry.sharedWith.length > 0;
  openModal(`${modalHeader('这一刻的小日子')}
    <article class="entry-detail">
      <div class="entry-detail-meta"><span>${entry.mood}</span><time>${entry.time}</time></div>
      <h3>${entry.title}</h3><p>${entry.content}</p><div class="entry-detail-tags"># ${entry.tags.replace(' · ', '　# ')}</div>
    </article>
    <div class="detail-privacy ${shared ? 'shared' : ''}">${icon(shared ? 'users' : 'lock')}<span><strong>${shared ? `已分享给 ${entry.sharedWith.join('、')}` : '仅自己可见'}</strong><small>任务计划和提醒始终保持私密</small></span></div>
    <button class="primary-button" data-entry-share="${id}">${icon(shared ? 'settings' : 'share')}${shared ? '管理分享' : '分享给指定的人'}</button>
    <button class="secondary-button" data-close>继续慢慢回顾</button>`);
}

function showShareManager(id) {
  const entry = entries[id];
  openModal(`${modalHeader(entry.sharedWith.length ? '管理这篇日记的分享' : '把这一刻分享给谁？')}
    <div class="share-entry-preview"><span>《${entry.title}》</span><p>朋友将看到：正文、图片、心情和标签</p></div>
    <div class="friend-list">
      ${['阿禾', '妈妈'].map((name, index) => `<label class="friend-option"><input type="checkbox" name="share-friend" value="${name}" ${entry.sharedWith.includes(name) ? 'checked' : ''}><span class="friend-avatar ${index ? 'warm' : ''}">${name[0]}</span><span><strong>${name}</strong><small>通过分享卡片获得查看权限</small></span><i>${icon('check')}</i></label>`).join('')}
    </div>
    <div class="share-safety">${icon('shield')}只有选中的朋友可以查看；对方不能修改。日记更新后会同步展示。</div>
    <button class="primary-button" id="save-share-settings">${icon('check')}保存分享范围</button>
    ${entry.sharedWith.length ? `<button class="secondary-button revoke-button" id="revoke-share">取消全部分享，恢复仅自己可见</button>` : `<p class="form-footnote">保存后再通过微信分享给选中的朋友，不会自动发送。</p>`}`);
  document.getElementById('save-share-settings').addEventListener('click', () => {
    const selected = [...document.querySelectorAll('input[name="share-friend"]:checked')].map(input => input.value);
    entry.sharedWith = selected;
    updateEntryUI(id);
    closeModal();
    showToast(selected.length ? `已更新：仅 ${selected.join('、')} 可以查看` : '已恢复为仅自己可见');
  });
  document.getElementById('revoke-share')?.addEventListener('click', () => {
    openModal(`${modalHeader('取消这篇日记的分享？')}
      <div class="revoke-illustration">${icon('lock')}</div><p class="revoke-copy">取消后，阿禾和妈妈将不能继续查看。<br>日记内容仍会保留在你的私人日记库中。</p>
      <button class="primary-button" id="confirm-revoke">确认取消分享</button><button class="secondary-button" data-entry-share="${id}">再想一想</button>`);
    document.getElementById('confirm-revoke').addEventListener('click', () => {
      entry.sharedWith = [];
      updateEntryUI(id);
      closeModal();
      showToast('已取消分享，这篇日记现在只有你能看');
    });
  });
}

function updateEntryUI(id) {
  const entry = entries[id];
  const row = document.querySelector(`#timeline-view [data-entry="${id}"]`)?.closest('.timeline-entry');
  if (!row) return;
  row.dataset.visibility = entry.sharedWith.length ? 'shared' : 'private';
  row.querySelector('.journal-card').classList.toggle('shared-entry', entry.sharedWith.length > 0);
  const button = row.querySelector('.entry-visibility');
  button.classList.toggle('shared', entry.sharedWith.length > 0);
  button.innerHTML = `${icon(entry.sharedWith.length ? 'users' : 'lock')}<span>${entry.sharedWith.length ? `分享给 ${entry.sharedWith.length} 人` : '仅自己'}</span>`;
  filterEntries(document.querySelector('[data-filter].active')?.dataset.filter || 'all');
}

function filterEntries(filter) {
  document.querySelectorAll('[data-filter]').forEach(button => button.classList.toggle('active', button.dataset.filter === filter));
  let count = 0;
  document.querySelectorAll('.timeline-entry').forEach(row => {
    const visible = filter === 'all' || row.dataset.visibility === filter;
    row.classList.toggle('hidden', !visible);
    if (visible) count++;
  });
  document.getElementById('journal-filter-count').textContent = `${count} 篇`;
  document.getElementById('empty-filter').classList.toggle('hidden', count > 0);
}

function showVoice() {
  openModal(`<div class="voice-modal">${modalHeader('说一句，小抄来整理')}
    <div class="voice-orb" id="voice-orb">${icon('mic')}</div>
    <h2 id="voice-title">想记录点什么？</h2>
    <p id="voice-description">工作、生活、明天的计划，都可以随口说。</p>
    <div class="voice-demo-text" id="voice-demo">例如：“明天上午十点把方案发给张老师，<br>下午记得买菜。今天写完了周报，心情不错。”</div>
    <button class="primary-button" id="start-voice">${icon('mic')}开始语音记录</button>
    <p class="voice-hint">原型将模拟识别过程 · 正式版需授权麦克风</p>
  </div>`);
  document.getElementById('start-voice').addEventListener('click', () => {
    document.getElementById('voice-orb').classList.add('listening');
    document.getElementById('voice-title').textContent = '正在听，请慢慢说…';
    document.getElementById('voice-description').textContent = '说完后，小抄会先给你确认';
    document.getElementById('start-voice').textContent = '正在模拟识别…';
    document.getElementById('start-voice').disabled = true;
    voiceTimer = setTimeout(showVoiceResult, 1800);
  });
}

function showVoiceResult() {
  openModal(`${modalHeader('小抄整理好了')}
    <span class="ai-label">${icon('sparkle')}已识别为 2 条计划、1 段日记</span>
    <div class="voice-demo-text">明天上午十点把方案发给张老师，下午记得买菜。今天写完了周报，心情不错。</div>
    <div class="organize-result">
      <div class="result-item"><span>☑️</span><div><strong>把方案发给张老师</strong><p>明天 · 10:00 · 待完成</p></div></div>
      <div class="result-item"><span>🥬</span><div><strong>记得买菜</strong><p>明天 · 下午 · 待完成</p></div></div>
      <div class="result-item"><span>📖</span><div><strong>今天写完了周报，心情不错</strong><p>保存为今日日记 · 😊 开心 · 仅自己可见</p></div></div>
    </div>
    <button class="primary-button" id="confirm-voice">${icon('check')}确认并保存</button>
    <button class="secondary-button" data-action="voice">重新说一次</button>
    <p class="voice-hint" style="text-align:center">保存前都可以修改，不会自动公开</p>`);
  document.getElementById('confirm-voice').addEventListener('click', () => {
    tasks.push({ id: Date.now(), title: '把方案发给张老师', time: '明天 10:00', done: false, priority: 'high' });
    tasks.push({ id: Date.now() + 1, title: '记得买菜', time: '明天下午', done: false, priority: 'low' });
    renderTasks();
    closeModal();
    navigate('today');
    showToast('已保存 2 条计划和 1 段日记');
  });
}

function showReminder() {
  openModal(`${modalHeader('提醒与复盘')}
    <div class="reminder-banner">${icon('bell')}<p>提醒是为了帮你想起来，不是为了催你。<br>按自己的节奏生活就好。</p></div>
    <div class="toggle-row"><span>任务到期提醒</span><button class="toggle on" aria-label="任务到期提醒"></button></div>
    <div class="toggle-row"><span>晚间复盘 · 21:00</span><button class="toggle on" aria-label="晚间复盘"></button></div>
    <div class="toggle-row"><span>每周生活回顾</span><button class="toggle" aria-label="每周生活回顾"></button></div>
    <button class="primary-button" data-close-and-toast="提醒偏好已保存">保存设置</button>`);
}

function showPrivacy() {
  openModal(`${modalHeader('你的日子，由你保管')}
    <div class="voice-orb">${icon('shield')}</div>
    <div class="organize-result">
      <div class="result-item"><span>🔒</span><div><strong>默认仅自己可见</strong><p>日记、任务和语音整理结果都不会自动公开。</p></div></div>
      <div class="result-item"><span>🎙️</span><div><strong>语音识别后删除原音</strong><p>保留文字记录，减少不必要的隐私数据。</p></div></div>
      <div class="result-item"><span>🌿</span><div><strong>分享由你决定</strong><p>分享前会再次确认，并支持随时取消。</p></div></div>
    </div>
    <button class="primary-button" data-close>知道啦</button>`);
}

function showSearch() {
  openModal(`${modalHeader('找回一个瞬间')}
    <div class="search-input-wrap">${icon('search')}<input id="search-input" placeholder="搜索内容、心情或标签" autofocus></div>
    <p class="search-results" id="search-results">试试搜索“热汤”“工作”或“十二月”。</p>`);
  document.getElementById('search-input').addEventListener('input', event => {
    const term = event.target.value.trim();
    document.getElementById('search-results').textContent = term ? (term.includes('汤') ? '找到 1 篇日记：冬天的第一锅汤' : term.includes('工作') || term.includes('周报') ? '找到 1 篇日记：午饭后的十分钟' : `没有找到“${term}”相关的日记`) : '试试搜索“热汤”“工作”或“十二月”。';
  });
}

function showTaskMenu(id) {
  const task = tasks.find(item => item.id === id);
  openModal(`${modalHeader('这件小事')}
    <div class="voice-demo-text">${escapeHtml(task.title)}<br><small>${escapeHtml(task.time)}</small></div>
    <button class="primary-button" id="move-tomorrow">${icon('calendar')}移到明天</button>
    <button class="secondary-button" id="delete-task" style="color:var(--red)">删除这项计划</button>`);
  document.getElementById('move-tomorrow').addEventListener('click', () => {
    task.time = task.time.replace('今天', '明天');
    renderTasks();
    closeModal();
    showToast('不着急，已经移到明天');
  });
  document.getElementById('delete-task').addEventListener('click', () => {
    tasks = tasks.filter(item => item.id !== id);
    renderTasks();
    closeModal();
    showToast('计划已删除');
  });
}

function buildCalendar() {
  const grid = document.getElementById('calendar-grid');
  const days = [];
  for (let i = 0; i < 2; i++) days.push(`<span class="calendar-day muted">${30 + i}</span>`);
  for (let day = 1; day <= 31; day++) {
    const marked = [1, 3, 5, 8, 12, 17, 24].includes(day);
    days.push(`<button class="calendar-day ${day === 5 ? 'today' : ''}" data-calendar-day="${day}">${day}${marked ? '<i></i>' : ''}</button>`);
  }
  for (let day = 1; day <= 3; day++) days.push(`<span class="calendar-day muted">${day}</span>`);
  grid.innerHTML = days.join('');
}

document.addEventListener('click', event => {
  const target = event.target.closest('button, [data-action]');
  if (!target) return;
  if (target.dataset.nav) navigate(target.dataset.nav);
  if (target.dataset.toggleTask) {
    const task = tasks.find(item => item.id === Number(target.dataset.toggleTask));
    task.done = !task.done;
    task.time = task.done ? '今天已完成' : task.time.replace('已完成', '').trim() || '今天待完成';
    renderTasks();
    if (task.done) showToast('又完成一件小事，真不错');
  }
  if (target.dataset.taskMenu) showTaskMenu(Number(target.dataset.taskMenu));
  if (target.dataset.action === 'add-task') showTaskForm();
  if (target.dataset.action === 'write-entry') showEntryForm();
  if (target.dataset.action === 'voice') showVoice();
  if (target.dataset.action === 'reminder') showReminder();
  if (target.dataset.action === 'privacy') showPrivacy();
  if (target.dataset.action === 'drafts') showDraftBox();
  if (target.dataset.action === 'search') showSearch();
  if (target.dataset.removeImage) {
    entryDraft.images = entryDraft.images.filter(image => String(image.id) !== target.dataset.removeImage);
    renderDraftImages();
    saveEntryDraft();
    showToast('图片已从草稿中移除');
  }
  if (target.dataset.moveImage !== undefined) moveDraftImage(Number(target.dataset.moveImage), Number(target.dataset.direction));
  if (target.dataset.previewImage) showImagePreview(target.dataset.previewImage);
  if (target.dataset.action === 'entry-visibility') showEntryVisibility();
  if (target.dataset.selectVisibility) updateEntryVisibility(target.dataset.selectVisibility);
  if (target.dataset.entry) {
    if (target.classList.contains('entry-detail-button')) showEntryDetail(Number(target.dataset.entry));
    else showShareManager(Number(target.dataset.entry));
  }
  if (target.dataset.entryShare) showShareManager(Number(target.dataset.entryShare));
  if (target.dataset.filter) filterEntries(target.dataset.filter);
  if (target.dataset.view) {
    document.querySelectorAll('[data-view]').forEach(button => button.classList.toggle('active', button === target));
    document.getElementById('timeline-view').classList.toggle('hidden', target.dataset.view !== 'timeline');
    document.getElementById('calendar-view').classList.toggle('hidden', target.dataset.view !== 'calendar');
  }
  if (target.dataset.calendarDay) showToast(`12月${target.dataset.calendarDay}日的小日子`);
  if (target.hasAttribute('data-close')) {
    if (previousModalContent) restorePreviousModal();
    else closeModal();
  }
  if (target.dataset.closeAndToast) { closeModal(); showToast(target.dataset.closeAndToast); }
  if (target.classList.contains('toggle')) target.classList.toggle('on');
});

backdrop.addEventListener('click', event => { if (event.target === backdrop) closeModal(); });
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !backdrop.hidden) closeModal(); });

renderTasks();
buildCalendar();
try {
  const savedDraft = JSON.parse(localStorage.getItem('xiaochao-entry-draft'));
  if (savedDraft && (savedDraft.title || savedDraft.content || savedDraft.images?.length)) entryDraft = savedDraft;
} catch (error) {
  localStorage.removeItem('xiaochao-entry-draft');
}
updateDraftEntry();
