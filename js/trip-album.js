const API_URL = window.YashYashConfig.API_URL;
const urlParams = new URLSearchParams(window.location.search);
const tripId = urlParams.get('id');
let currentUser = null;
let tripData = null;
const PHOTO_PAGE_LIMIT = 12;
const MAX_UPLOAD_BATCH = 20;
const MAX_TRIP_PHOTOS = 100;
let allPhotos = [];
let loadedPage = 0;
let totalPhotos = 0;
let hasMorePhotos = false;
let isLoadingPhotos = false;
let sortables = [];
let currentUploadDay = 0;
let currentLightboxPhotoId = null;
let isUploadingPhotos = false;
function denyAccess() { alert('你沒有權限存取這個內容'); window.location.href = 'index.html'; }

window.onload = async () => {
    currentUser = await window.YashYashSession.ready;
    if (!tripId) return window.location.href = 'index.html';
    const backBtn = document.getElementById('back-to-details');
    if (backBtn) backBtn.addEventListener('click', () => { window.location.href = `trip-details.html?id=${encodeURIComponent(tripId)}`; });
    const deleteButton = document.getElementById('btn-delete-photo');
    if (deleteButton) deleteButton.addEventListener('click', event => {
        event.stopPropagation();
        if (currentLightboxPhotoId) deletePhoto(currentLightboxPhotoId);
    });

    try {
        const tripRes = await apiFetch(`${API_URL}/api/trips/${tripId}`);
        if (tripRes.status === 403) return denyAccess();
        if (!tripRes.ok) throw new Error('載入行程失敗');
        tripData = await tripRes.json();
        await loadPhotos({ pagesToLoad: Math.max(1, loadedPage) });
    } catch (err) {
        console.error("初始化失敗", err);
    }
};

// --- 2. 載入照片資料 (支援分頁) ---
async function fetchPhotoPage(page) {
    const res = await apiFetch(`${API_URL}/api/trips/${encodeURIComponent(tripId)}/photos?page=${page}&limit=${PHOTO_PAGE_LIMIT}`);
    if (res.status === 403) {
        denyAccess();
        return null;
    }
    if (!res.ok) throw new Error("載入照片失敗");
    const payload = await res.json().catch(() => null);
    if (Array.isArray(payload)) {
        return { items: payload, page: 1, total: payload.length, hasMore: false };
    }
    if (!payload || !Array.isArray(payload.items)) {
        console.error("照片資料格式錯誤");
        return { items: [], page, total: 0, hasMore: false };
    }
    return payload;
}

function mergeUniquePhotos(existing, incoming) {
    const map = new Map();
    for (const photo of existing) {
        if (photo && photo._id !== undefined) map.set(String(photo._id), photo);
    }
    for (const photo of incoming) {
        if (photo && photo._id !== undefined) map.set(String(photo._id), photo);
    }
    return Array.from(map.values());
}

async function loadPhotos({ append = false, pagesToLoad = 1 } = {}) {
    if (isLoadingPhotos) return;
    isLoadingPhotos = true;
    renderPagination();
    try {
        if (append) {
            const nextPage = loadedPage + 1;
            const data = await fetchPhotoPage(nextPage);
            if (!data) return;
            allPhotos = mergeUniquePhotos(allPhotos, data.items);
            loadedPage = data.page || nextPage;
            totalPhotos = Number.isInteger(data.total) ? data.total : allPhotos.length;
            hasMorePhotos = Boolean(data.hasMore);
        } else {
            const targetPages = Math.max(1, pagesToLoad);
            let collected = [];
            let lastPage = 0;
            let total = 0;
            let hasMore = false;
            for (let p = 1; p <= targetPages; p++) {
                const data = await fetchPhotoPage(p);
                if (!data) return;
                collected = mergeUniquePhotos(collected, data.items);
                lastPage = data.page || p;
                total = Number.isInteger(data.total) ? data.total : collected.length;
                hasMore = Boolean(data.hasMore);
                if (!hasMore) break;
            }
            allPhotos = collected;
            loadedPage = lastPage;
            totalPhotos = total;
            hasMorePhotos = hasMore;
        }
        renderAlbum();
    } catch (err) {
        console.error("載入照片失敗", err);
    } finally {
        isLoadingPhotos = false;
        renderPagination();
    }
}

function renderPagination() {
    let container = document.getElementById("album-pagination");
    if (!container) {
        const albumMain = document.querySelector(".album-container");
        if (!albumMain) return;
        container = document.createElement("div");
        container.id = "album-pagination";
        container.className = "album-pagination";
        albumMain.appendChild(container);
    }
    container.style.cssText = "display:flex; flex-direction:column; align-items:center; gap:8px; margin:16px 0 24px;";
    container.replaceChildren();

    if (totalPhotos === 0 && allPhotos.length === 0) return;

    const info = document.createElement("p");
    info.className = "empty-text";
    info.style.margin = "0";
    info.textContent = `已載入 ${allPhotos.length} / ${totalPhotos} 張照片（單趟上限 ${MAX_TRIP_PHOTOS} 張）`;
    container.appendChild(info);

    if (hasMorePhotos) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn-small";
        btn.disabled = isLoadingPhotos;
        btn.textContent = isLoadingPhotos ? "載入中..." : "載入更多照片";
        btn.addEventListener("click", () => loadPhotos({ append: true }));
        container.appendChild(btn);
    }
}

// --- 3. 渲染相簿畫面 (日期分類) ---
function renderAlbum() {
    const wrapper = document.getElementById('days-album-wrapper');
    if (!wrapper || !tripData) return;

    wrapper.replaceChildren();
    sortables.forEach(s => s.destroy ? s.destroy() : null);
    sortables = [];

    const startDate = new Date(tripData.startDate);

    const days = Array.isArray(tripData.days) ? tripData.days : [];
    for (let i = 0; i < days.length; i++) {
        const currentDate = new Date(startDate);
        currentDate.setDate(startDate.getDate() + i);
        const dateStr = currentDate.toLocaleDateString('zh-TW', { month: 'short', day: 'numeric', weekday: 'short' });

        const dayPhotos = allPhotos.filter(p => p.dayIndex === i);
        
        const daySection = document.createElement('div');
        daySection.className = 'day-section';
        const header = document.createElement('div');
        header.className = 'day-header-wrapper';
        header.style.cssText = 'display:flex; justify-content:space-between; align-items:center; margin-top:20px; padding:10px; border-bottom:1px solid var(--clay);';
        const labels = document.createElement('div');
        const title = document.createElement('span'); title.className = 'day-title'; title.style.cssText = 'font-weight:bold; font-size:1.2rem;'; title.textContent = `Day ${i + 1}`;
        const date = document.createElement('span'); date.className = 'day-date'; date.style.cssText = 'margin-left:10px; color:#888;'; date.textContent = dateStr;
        labels.append(title, date);
        const uploadButton = document.createElement('button'); uploadButton.className = 'btn-upload-day'; uploadButton.style.cssText = 'background:var(--accent-color); color:white; border:none; padding:5px 10px; border-radius:5px; cursor:pointer;'; uploadButton.textContent = '＋ 上傳'; uploadButton.disabled = isUploadingPhotos; uploadButton.addEventListener('click', () => openUpload(i));
        header.append(labels, uploadButton);
        const grid = document.createElement('div');
        grid.className = 'photo-grid'; grid.id = `grid-day-${i}`; grid.dataset.day = String(i); grid.style.cssText = 'display:grid; grid-template-columns:repeat(3, 1fr); gap:5px; padding:10px; min-height:50px;';
        dayPhotos.forEach(photo => {
            const photoItem = document.createElement('div'); photoItem.className = 'photo-item'; photoItem.dataset.id = String(photo._id); photoItem.style.cssText = 'aspect-ratio:1; overflow:hidden; background:#eee;';
            const img = document.createElement('img'); img.style.cssText = 'width:100%; height:100%; object-fit:cover;';
            const safeSrc = window.safeImageSource(photo.imageData, ''); if (safeSrc) img.src = safeSrc;
            photoItem.addEventListener('click', () => viewPhoto(photo._id));
            photoItem.appendChild(img); grid.appendChild(photoItem);
        });
        daySection.append(header, grid);
        wrapper.appendChild(daySection);

        const el = document.getElementById(`grid-day-${i}`);
        sortables.push(new Sortable(el, {
            group: 'shared-album',
            animation: 150,
            onEnd: async (evt) => {
                try {
                    const targetDayIdx = parseInt(evt.to.getAttribute('data-day'));
                    await handleReorder(targetDayIdx, evt.to);
                    if (evt.from !== evt.to) {
                        const fromDayIdx = parseInt(evt.from.getAttribute('data-day'));
                        await handleReorder(fromDayIdx, evt.from);
                    }
                } catch (error) {
                    console.error('照片排序失敗:', error);
                    await loadPhotos();
                    alert('照片排序失敗，已還原目前儲存的順序');
                }
            }
        }));
    }
}

// --- 4. 上傳邏輯 (批量上傳) ---
function openUpload(dayIdx) {
    if (isUploadingPhotos) return;
    currentUploadDay = dayIdx;
    document.getElementById('photo-input').click();
}

async function handleFileUpload(event) {
    const files = Array.from(event.target.files);
    if (files.length === 0 || isUploadingPhotos) return;

    if (files.length > MAX_UPLOAD_BATCH) {
        window.showToast?.(`單次最多只能選擇 ${MAX_UPLOAD_BATCH} 張照片`, "error", 5500);
        event.target.value = "";
        return;
    }
    if (totalPhotos + files.length > MAX_TRIP_PHOTOS) {
        const remaining = Math.max(0, MAX_TRIP_PHOTOS - totalPhotos);
        window.showToast?.(`超過單趟相簿上限（最多 ${MAX_TRIP_PHOTOS} 張，目前尚可上傳 ${remaining} 張）`, "error", 5500);
        event.target.value = "";
        return;
    }

    const uploadDay = currentUploadDay;
    const baseOrder = window.YashYashPhotoUtils.nextPhotoBaseOrder(allPhotos, uploadDay);
    const status = document.getElementById('upload-status');
    let completed = 0;
    isUploadingPhotos = true;
    document.querySelectorAll('.btn-upload-day').forEach(button => { button.disabled = true; });
    status.classList.remove('hidden');
    status.textContent = `正在處理 / 上傳照片 0 / ${files.length}`;

    try {
        const results = await window.YashYashPhotoUtils.runBounded(files, async (file, index) => {
            const imageData = await window.YashYashPhotoUtils.preprocessPhoto(file);
            const response = await apiFetch(`${API_URL}/api/trips/${encodeURIComponent(tripId)}/photos`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ imageData, dayIndex: uploadDay, order: baseOrder + index })
            });
            if (!response.ok) {
                const result = await response.json().catch(() => ({}));
                throw new Error(result.message || '伺服器拒絕照片資料');
            }
        }, 3, () => {
            completed++;
            status.textContent = `正在處理 / 上傳照片 ${completed} / ${files.length}`;
        });

        results.forEach((result, index) => {
            if (result.status === 'rejected') window.showToast?.(`${files[index].name}：${result.reason?.message || '圖片處理失敗'}`, 'error', 5500);
        });
        await loadPhotos();
        const failures = results.filter(result => result.status === 'rejected').length;
        window.showToast?.(failures ? `${files.length - failures} 張完成，${failures} 張失敗` : '照片上傳完成', failures ? 'error' : 'info');
    } finally {
        event.target.value = '';
        isUploadingPhotos = false;
        document.querySelectorAll('.btn-upload-day').forEach(button => { button.disabled = false; });
        status.classList.add('hidden');
    }
}

// --- 5. 預覽與刪除 (Lightbox) ---
function viewPhoto(id) {
    const lb = document.getElementById('lightbox');
    const lbImg = document.getElementById('lightbox-img');
    const lbText = document.getElementById('lightbox-text');
    const delBtn = document.getElementById('btn-delete-photo');

    const photo = allPhotos.find(p => p._id === id);
    if (!lb || !lbImg || !photo) return;

    const safeSrc = window.safeImageSource(photo.imageData, '');
    lbImg.src = safeSrc;
    lbText.textContent = `由 ${photo.uploader} 分享`;
    lb.classList.remove('hidden');

    currentLightboxPhotoId = id;
    const isAdmin = currentUser.role === 'admin';
    const isOwner = photo?.uploaderAccount === currentUser.account;
    const isCreator = tripData?.creatorId
        ? String(tripData.creatorId) === String(currentUser._id)
        : (tripData?.creatorAccount || tripData?.participants?.[0]) === currentUser.account;
    delBtn.style.display = (isAdmin || isOwner || isCreator) ? 'block' : 'none';
    
}

// 修改後的 closeLightbox 函數
function closeLightbox() {
    const lb = document.getElementById('lightbox');
    const lbImg = document.getElementById('lightbox-img');
    if (lb) lb.classList.add('hidden');
    if (lbImg) lbImg.src = ""; // 關閉時清空圖片，釋放記憶體並防止下次開啟閃爍
    currentLightboxPhotoId = null;
}

async function deletePhoto(id) {
    if (!confirm("確定要刪除這張照片嗎？")) return;
    try {
        const res = await apiFetch(`${API_URL}/api/photos/${id}`, { method: 'DELETE' });
        if (res.ok) {
            closeLightbox();
            await loadPhotos({ pagesToLoad: Math.max(1, loadedPage) });
        } else {
            alert("刪除失敗");
        }
    } catch (e) {
        alert("刪除失敗");
    }
}

// --- 6. 重新排序 API ---
async function handleReorder(dayIdx, gridElement) {
    const items = gridElement.querySelectorAll('.photo-item');
    const photoOrders = Array.from(items).map((item, index) => ({
        id: item.dataset.id,
        dayIndex: dayIdx,
        order: index
    }));

    const response = await apiFetch(`${API_URL}/api/photos/reorder`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ photoOrders })
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
}

// --- 7. 打包下載 ---
async function downloadAllPhotos() {
    if (hasMorePhotos) {
        while (hasMorePhotos) {
            const prevLength = allPhotos.length;
            await loadPhotos({ append: true });
            if (allPhotos.length === prevLength) break;
        }
    }
    if (allPhotos.length === 0) return alert("相簿裡沒有照片可以下載");

    const zip = new JSZip();
    const folder = zip.folder(`${tripData.title}_相簿`);

    allPhotos.forEach((p, index) => {
        const base64Data = typeof p.imageData === "string" && p.imageData.includes(",") ? p.imageData.split(",")[1] : "";
        if (base64Data) folder.file(`Day${p.dayIndex + 1}_${index}.jpg`, base64Data, {base64: true});
    });

    try {
        const content = await zip.generateAsync({type:"blob"});
        saveAs(content, `${tripData.title}_旅行回憶.zip`);
    } catch (e) {
        alert("下載打包失敗");
    }
}

