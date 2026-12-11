// main.js - 首頁核心功能
const API_URL = window.YashYashConfig.API_URL;
let currentUser = null;
const realtimeProposalNotifications = new Set();

// ===== 初始化載入 =====
window.onload = async function() {
    currentUser = await window.YashYashSession.ready;
    
    // 更新側邊欄使用者資訊
    document.getElementById('side-display-name').textContent = currentUser.nickname || currentUser.account;
    document.getElementById('side-account').textContent = currentUser.account || '';
    
    // 載入頭像
    if (currentUser.avatar) {
        document.getElementById('side-user-avatar').src = window.safeImageSource(currentUser.avatar, 'img/default-avatar.svg');
    }
    
    // 首頁首次載入由已驗證的 bootstrap 一次取得，避免 session 驗證後再串接多次 API 往返。
    const bootstrap = window.YashYashSession.bootstrapData;
    if (bootstrap) {
        await Promise.allSettled([
            loadMarquee(bootstrap.marqueeText),
            loadProposals(bootstrap.proposals),
            loadMyTrips(bootstrap.trips),
            checkNotifications(bootstrap.notifications)
        ]);
    } else {
        await Promise.allSettled([loadMarquee(), loadProposals(), loadMyTrips(), checkNotifications()]);
    }
    initializeNotificationRealtime();
};

// ===== 跑馬燈載入 =====
async function loadMarquee(prefetchedText) {
    try {
        if (typeof prefetchedText === 'string') {
            document.getElementById('marquee-text').innerText = prefetchedText || '歡迎來到 YashYash！';
            return;
        }
        const res = await fetch(`${API_URL}/api/settings/marquee`);
        const data = await res.json();
        document.getElementById('marquee-text').innerText = data.text || '歡迎來到 YashYash！';
    } catch (e) {
        console.error("載入跑馬燈失敗:", e);
    }
}

// ===== 載入公告欄提案 =====
function createProposalCard(p, todayTaiwan) {
    const isCreator = p.creatorId
        ? String(p.creatorId) === String(currentUser._id)
        : (p.creatorAccount || p.votes?.[0]) === currentUser.account;
    const votes = Array.isArray(p.votes) ? p.votes : [];
    const hasVoted = votes.includes(currentUser.account);
    const progress = Math.min((votes.length / p.min) * 100, 100);
    const displayStatus = window.YashYashTripOrder.getProposalDisplayStatus(p, todayTaiwan);
    const isExpired = displayStatus === 'expired';
    const isPending = displayStatus === 'pending';

    const card = document.createElement('div');
    card.className = `proposal-card wabi-card${isExpired ? ' proposal-expired' : ''}`;

    const header = document.createElement('div');
    header.className = 'proposal-card-header';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'proposal-title-wrap';
    const title = document.createElement('strong');
    title.className = 'proposal-card-title';
    title.textContent = (typeof p.title === 'string' && p.title.trim()) ? p.title.trim() : `${p.creator} 發起的旅行`;
    titleWrap.appendChild(title);
    if (typeof p.destination === 'string' && p.destination.trim()) {
        const dest = document.createElement('div');
        dest.className = 'proposal-destination';
        dest.textContent = `📍 ${p.destination.trim()}`;
        titleWrap.appendChild(dest);
    }
    header.appendChild(titleWrap);

    const headerActions = document.createElement('div');
    headerActions.className = 'proposal-header-actions';
    if (isExpired) {
        const expiredBadge = document.createElement('span');
        expiredBadge.className = 'status-badge proposal-expired-badge';
        expiredBadge.textContent = '已過期';
        headerActions.appendChild(expiredBadge);
    }
    if (isCreator) {
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'btn-small proposal-header-btn';
        edit.textContent = '✏️ 編輯';
        edit.addEventListener('click', () => editProposal(p._id));
        headerActions.appendChild(edit);

        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'btn-small proposal-header-btn proposal-delete-btn';
        del.setAttribute('aria-label', '刪除提案');
        del.title = '刪除提案';
        del.textContent = '🗑️';
        del.addEventListener('click', () => deleteProposal(p._id));
        headerActions.appendChild(del);
    }
    if (headerActions.childElementCount > 0) header.appendChild(headerActions);
    card.appendChild(header);

    const date = document.createElement('div');
    date.style.cssText = 'margin:12px 0;color:#595959;';
    date.textContent = `📅 ${formatDate(p.start)} ~ ${formatDate(p.end)}`;
    card.appendChild(date);

    const summary = document.createElement('div');
    summary.style.cssText = 'background:var(--bg-color);padding:12px;border-radius:8px;margin:12px 0;';
    const progressText = document.createElement('div');
    progressText.style.cssText = 'font-weight:bold;color:var(--brand-strong);';
    progressText.textContent = `參加人數 ${votes.length} / ${p.min}`;
    const track = document.createElement('div');
    track.style.cssText = 'background:#ddd;height:8px;border-radius:10px;overflow:hidden;';
    const bar = document.createElement('div');
    bar.style.cssText = `background:var(--accent-color);height:100%;width:${progress}%;transition:width .3s;`;
    track.appendChild(bar);
    summary.append(progressText, track);
    card.appendChild(summary);

    if (isPending) {
        const pending = document.createElement('div');
        pending.style.cssText = 'background:#fff3cd;padding:10px;border-radius:8px;margin:10px 0;border-left:3px solid var(--clay);';
        const strong = document.createElement('strong');
        strong.textContent = '🎉 人數已達標！';
        const small = document.createElement('small');
        small.textContent = '等待發起人確認建立正式行程';
        pending.append(strong, document.createElement('br'), small);
        card.appendChild(pending);
    }

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:8px;margin-top:15px;';
    const voteBtn = document.createElement('button');
    voteBtn.type = 'button';
    voteBtn.className = isExpired ? 'btn-small proposal-expired-btn' : 'btn-primary';
    voteBtn.style.flex = '1';
    if (isExpired) {
        voteBtn.textContent = '提案已過期';
        voteBtn.disabled = true;
    } else {
        voteBtn.textContent = hasVoted ? '✓ 已報名' : '✋ 我要參加';
        voteBtn.disabled = hasVoted;
        if (!hasVoted) voteBtn.addEventListener('click', () => vote(p._id));
    }
    actions.appendChild(voteBtn);
    card.appendChild(actions);
    return card;
}

async function loadProposals(prefetchedProposals) {
    const board = document.getElementById('announcement-board');
    let expiredContainer = document.getElementById('expired-proposals-container');
    if (!expiredContainer && board?.parentNode) {
        expiredContainer = document.createElement('div');
        expiredContainer.id = 'expired-proposals-container';
        expiredContainer.className = 'expired-proposals-container';
        board.insertAdjacentElement('afterend', expiredContainer);
    }

    try {
        let proposals = prefetchedProposals;
        if (!Array.isArray(proposals)) {
            const res = await apiFetch(`${API_URL}/api/proposals`);
            if (!res.ok) throw new Error('載入失敗');
            proposals = await res.json();
        }

        const todayTaiwan = window.YashYashTripOrder.taiwanDateKey();
        const { active, expired } = window.YashYashTripOrder.partitionProposals(proposals, todayTaiwan);

        if (active.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'empty-text';
            empty.textContent = proposals.length === 0 ? '目前沒有公告中的行程提案。' : '目前沒有進行中的旅行提案。';
            board.replaceChildren(empty);
        } else {
            board.replaceChildren(...active.map(p => createProposalCard(p, todayTaiwan)));
        }

        if (expiredContainer) {
            if (expired.length === 0) {
                expiredContainer.replaceChildren();
            } else {
                const details = document.createElement('details');
                details.className = 'expired-proposals-section';
                const summary = document.createElement('summary');
                summary.className = 'expired-proposals-summary';
                summary.textContent = `已過期提案 (${expired.length})`;
                const expiredBoard = document.createElement('div');
                expiredBoard.className = 'board expired-proposals-board';
                expired.forEach(p => expiredBoard.appendChild(createProposalCard(p, todayTaiwan)));
                details.append(summary, expiredBoard);
                expiredContainer.replaceChildren(details);
            }
        }
    } catch (e) {
        console.error("載入提案失敗:", e);
        board.innerHTML = '<p class="empty-text" style="color: var(--danger);">載入失敗，請重新整理頁面</p>';
        if (expiredContainer) expiredContainer.replaceChildren();
    }
}

// ===== 編輯提案功能 =====
async function editProposal(proposalId) {
    try {
        // 取得目前提案資料
        const res = await apiFetch(`${API_URL}/api/proposals`);
        const proposals = await res.json();
        const proposal = proposals.find(p => p._id === proposalId);
        
        if (!proposal) {
            alert("找不到該提案");
            return;
        }
        
        // 彈出編輯視窗
        const newStart = prompt("修改開始日期 (YYYY-MM-DD):", proposal.start);
        if (!newStart) return;
        
        const newEnd = prompt("修改結束日期 (YYYY-MM-DD):", proposal.end);
        if (!newEnd) return;
        
        const newMin = prompt("修改最低成行人數:", proposal.min);
        if (!newMin) return;
        
        // 驗證日期
        if (new Date(newEnd) < new Date(newStart)) {
            alert("結束日期不能早於開始日期！");
            return;
        }
        
        // 送出修改
        const updateRes = await apiFetch(`${API_URL}/api/proposals/${proposalId}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                start: newStart,
                end: newEnd,
                min: parseInt(newMin)
            })
        });
        
        if (updateRes.ok) {
            alert("✅ 提案已成功更新！");
            await loadProposals(); // 重新載入列表
        } else {
            const error = await updateRes.json();
            alert("❌ 更新失敗：" + error.message);
        }
        
    } catch (e) {
        console.error("編輯提案失敗:", e);
        alert("網路錯誤，請稍後再試");
    }
}

// ===== 投票功能 =====
async function vote(proposalId) {
    try {
        const res = await apiFetch(`${API_URL}/api/proposals/vote`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                proposalId,
                account: currentUser.account
            })
        });
        
        if (res.ok) {
            const data = await res.json();
            
            // 如果達標了，顯示特別提示
            if (data.status === 'pending') {
                alert("🎉 恭喜！你的參加讓這個行程達成門檻了！\n發起人將收到通知來建立正式行程。");
            } else {
                alert("✅ 參加成功！");
            }
            
            await loadProposals();
        } else {
            const error = await res.json();
            alert(error.message);
        }
    } catch (e) {
        alert("投票失敗，請稍後再試");
    }
}

// ===== 刪除提案 =====
async function deleteProposal(proposalId) {
    if (!confirm("確定要刪除這個提案嗎？此操作無法復原。")) return;
    
    try {
        const res = await apiFetch(`${API_URL}/api/proposals/${proposalId}`, {
            method: 'DELETE'
        });
        
        if (res.ok) {
            alert("✅ 提案已刪除");
            await loadProposals();
        }
    } catch (e) {
        alert("刪除失敗");
    }
}

// ===== 載入我的行程 =====
async function loadMyTrips(prefetchedTrips) {
    const tripList = document.getElementById('trip-list');
    
    try {
        let trips = prefetchedTrips;
        if (!Array.isArray(trips)) {
            const res = await apiFetch(`${API_URL}/api/my-trips`);
            if (!res.ok) throw new Error('載入失敗');
            trips = await res.json();
        }
        
        // 取得今天的日期（格式：YYYY-MM-DD）
        const today = window.YashYashTripOrder.localDateKey();
        
        // 過濾出尚未結束的行程（結束日期 >= 今天）
        const upcomingTrips = window.YashYashTripOrder.sortUpcomingTrips(trips, today);
        
        if (upcomingTrips.length === 0) {
            tripList.innerHTML = '<p class="empty-text">尚無確定的行程。</p>';
            return;
        }
        
        tripList.replaceChildren();
        upcomingTrips.forEach((t, index) => {
            const dayCount = Math.ceil((new Date(t.endDate) - new Date(t.startDate)) / (1000 * 60 * 60 * 24)) + 1;
            const daysLeft = window.YashYashTripOrder.daysUntilDate(t.startDate);
            
            const card=document.createElement('a'); card.className=`trip-card wabi-card${index === 0 ? ' trip-hero' : ''}`; card.href=`trip-details.html?id=${encodeURIComponent(t._id)}`;
            const title=document.createElement('strong'); title.className='trip-card-title'; title.textContent=t.title; card.appendChild(title);
            const badge=document.createElement('span'); badge.className='status-badge trip-status'; badge.textContent=t.startDate<today?'旅途中':daysLeft===0?'今天出發！':`還有 ${daysLeft} 天`; card.appendChild(badge);
            const date=document.createElement('div'); date.className='trip-card-meta'; date.textContent=`📅 ${formatDate(t.startDate)} ~ ${formatDate(t.endDate)} (${dayCount} 天)`; card.appendChild(date);
            const people=document.createElement('div'); people.className='trip-card-meta'; people.textContent=`👥 ${t.participants.length} 位夥伴`; card.appendChild(people);
            const footer=document.createElement('div'); footer.className='trip-card-footer'; footer.textContent=index===0?'查看行程 →':'點擊查看詳情 →'; card.appendChild(footer); tripList.appendChild(card); });
        
    } catch (e) {
        console.error("載入行程失敗:", e);
        tripList.innerHTML = '<p class="empty-text" style="color: var(--danger);">載入失敗</p>';
    }
}

// ===== 檢查通知 =====
async function checkNotifications(prefetchedNotifications) {
    try {
        let notifications = prefetchedNotifications;
        if (!Array.isArray(notifications)) {
            const res = await apiFetch(`${API_URL}/api/notifications`);
            if (!res.ok) return;
            notifications = await res.json();
        }
        if (!Array.isArray(notifications)) return;
        const badge = document.getElementById('notification-badge');
        const count = document.getElementById('notification-count');
        count.textContent = String(notifications.length);
        badge.classList.toggle('hidden', notifications.length === 0);
        badge.setAttribute('aria-label', `${notifications.length} 個待處理通知`);
    } catch (e) {
        console.error("檢查通知失敗:", e);
    }
}

function handleProposalPendingNotification(event) {
    const proposalId = event?.proposalId;
    if (!proposalId || realtimeProposalNotifications.has(proposalId)) return;
    realtimeProposalNotifications.add(proposalId);
    checkNotifications();
    window.showToast?.('旅遊提案已達成最低參加人數');
}

function refreshNotificationsOnConnect() {
    checkNotifications();
}

async function initializeNotificationRealtime() {
    if (!window.YashYashRealtime) return;
    window.YashYashRealtime.on('notification:proposal-pending', handleProposalPendingNotification);
    window.YashYashRealtime.on('connect', refreshNotificationsOnConnect);
    try { await window.YashYashRealtime.connect(); } catch (error) { /* REST badge remains available */ }
}

// ===== 側邊選單控制 =====
function toggleMenu() {
    const menu = document.getElementById('side-menu');
    setMenuOpen(!menu.classList.contains('active'));
}

function setMenuOpen(open) {
    const menu = document.getElementById('side-menu');
    menu.classList.toggle('active', open);
    menu.inert = !open;
    menu.setAttribute('aria-hidden', String(!open));
    document.getElementById('menu-open').setAttribute('aria-expanded', String(open));
    document.getElementById('drawer-overlay').hidden = !open;
    document.body.classList.toggle('drawer-open', open);
    if (open) document.getElementById('menu-close').focus();
    else document.getElementById('menu-open').focus();
}

document.getElementById('menu-open').addEventListener('click', toggleMenu);
document.getElementById('menu-close').addEventListener('click', () => setMenuOpen(false));
document.getElementById('drawer-overlay').addEventListener('click', () => setMenuOpen(false));
document.getElementById('menu-logout').addEventListener('click', logout);
document.getElementById('logout-cancel-btn')?.addEventListener('click', closeLogoutConfirmModal);
document.getElementById('logout-confirm-btn')?.addEventListener('click', confirmLogout);
document.getElementById('logout-confirm-modal')?.addEventListener('click', event => {
    if (event.target === event.currentTarget) closeLogoutConfirmModal();
});
document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    const logoutModal = document.getElementById('logout-confirm-modal');
    if (logoutModal && !logoutModal.hidden) {
        closeLogoutConfirmModal();
        return;
    }
    if (document.body.classList.contains('drawer-open')) setMenuOpen(false);
});

// ===== 登出功能 =====
function openLogoutConfirmModal() {
    const modal = document.getElementById('logout-confirm-modal');
    if (!modal) {
        confirmLogout();
        return;
    }
    modal.hidden = false;
    document.getElementById('logout-cancel-btn')?.focus?.();
}

function closeLogoutConfirmModal() {
    const modal = document.getElementById('logout-confirm-modal');
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    if (document.body.classList.contains('drawer-open')) {
        document.getElementById('menu-logout')?.focus?.();
    } else {
        document.getElementById('menu-open')?.focus?.();
    }
}

function confirmLogout() {
    if (window.YashYashSession?.clear) {
        window.YashYashSession.clear();
        return;
    }
    window.YashYashRealtime?.disconnect?.();
    localStorage.removeItem('yashyash_user');
    localStorage.removeItem('yashyash_token');
    location.href = 'login.html';
}

function logout() {
    openLogoutConfirmModal();
}

// ===== 日期格式化工具 =====
function formatDate(dateString) {
    const date = new Date(dateString);
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    
    const weekdays = ['日', '一', '二', '三', '四', '五', '六'];
    const weekday = weekdays[date.getDay()];
    
    return `${year}/${month}/${day} (${weekday})`;
}

