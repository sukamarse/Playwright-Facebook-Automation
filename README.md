# FB Automation v2

Bot tự động comment Facebook đa luồng, chạy trên **Node.js HTTP/SSE Web UI + Playwright** (Chrome hiển thị `headless: false`).

---
Note: Project được xây dựng cho mục đích cá nhân, việc triển khai code được thực hiện với sự hỗ trợ của các công cụ AI
---

## 📁 Cấu trúc dự án

```
Playwright-Facebook-Automation/
├── package.json
├── google-appscript.js   ← Code dán vào Google Apps Script
├── src/
│   ├── config.json       ← Cấu hình dataRoot & port web server
│   ├── server.js         ← Node.js HTTP + SSE server điều khiển bot
│   ├── shared.js         ← Helpers & Chrome flags dùng chung
│   └── worker.js         ← Bot logic (1 tiến trình / profile)
└── ui/
    └── index.html        ← Giao diện Web UI (mở qua trình duyệt)
```

---

## ⚙️ Cài đặt & Chạy

```bash
# 1. Vào thư mục dự án
cd Playwright-Facebook-Automation

# 2. Cài dependencies (chỉ có playwright, không còn electron)
npm install

# 3. Chạy server & tự mở Web UI tại http://127.0.0.1:3456
npm start
```

Tùy chọn:
- Chạy không tự mở trình duyệt: `node src/server.js --no-open` (hoặc đặt biến môi trường `NO_OPEN=1`).
- Đổi port tạm thời: đặt biến môi trường `PORT=4000` (hoặc sửa `port` trong `src/config.json`).

> Yêu cầu máy đã cài **Google Chrome** vì bot dùng `channel: 'chrome'` và chạy `headless: false`.

---

## 📂 Dữ liệu lưu ở đâu

Mặc định tại `C:\Playwright\` (có thể đổi trực tiếp trên Web UI hoặc trong `src/config.json`):

```
C:\Playwright\
├── profiles.json          ← Danh sách profile + proxy + đường dẫn ảnh + delay riêng
├── settings.json          ← Cấu hình chung (URL Apps Script, khung giờ, delay global)
├── Images\                ← Ảnh đính kèm upload từ Web UI (tự động lưu theo profile)
├── ChromeData\
│   ├── Nick1\             ← Session Chrome của profile "Nick1"
│   └── ...
└── Logs\
    ├── 2026-12-24.log
    └── ...
```

Log được **buffer trong RAM** và ghi ra ổ đĩa mỗi **15 phút** (hoặc khi tích lũy 200 dòng) để giảm số lần HDD spin-up.

---

## 🗂️ Cấu trúc Google Sheet

Mỗi sheet = 1 profile. Tên sheet phải **khớp chính xác** với tên profile trong app.

| Cột A | Cột B | Cột I |
|---|---|---|
| Link Facebook | Status (tự động) | Timestamp lần cuối fetch |
| https://fb.com/... | _(trống)_ | 🕐 Last successful fetch: ... |
| https://fb.com/... | FAIL | |
| https://fb.com/... | BLOCK | |

- **FAIL**: Link bị lỗi không comment được (thử lại 2 vòng liên tiếp vẫn fail).
- **BLOCK**: Facebook chặn tính năng comment tại bài viết này. Bot bỏ qua link này trong ngày (tự động reset khi sang ngày mới).

Sheet đặc biệt tên **`comments`** (viết thường) chứa danh sách nội dung comment, mỗi dòng 1 câu.

Sheet nào tên bắt đầu bằng `_` sẽ bị bỏ qua (dùng để ghi chú / config).

---

## 🔌 Cài đặt Google Apps Script

1. Mở Google Sheet → **Extensions → Apps Script**
2. Xóa toàn bộ code mặc định, dán nội dung file `google-appscript.js` vào
3. **Deploy → New deployment → Web app**
   - Execute as: **Me**
   - Who has access: **Anyone**
4. Copy URL deployment dán vào ô URL trên Web UI
5. Khi cập nhật script: **Deploy → Manage deployments → Edit → New version → Deploy**

---

## 🚀 Hướng dẫn sử dụng

### Lần đầu (đăng nhập)
1. Thêm profile → nhấn **🌐 Mở** → đăng nhập Facebook trong cửa sổ Chrome mở ra → đóng lại
2. Lặp lại cho từng profile

### Chạy bot
1. Tick chọn các profile muốn chạy
2. Dán URL Google Apps Script
3. Cài khung giờ hoạt động và thời gian nghỉ giữa các post
4. Nhấn **▶ BẮT ĐẦU CHẠY ĐA LUỒNG**
5. Có thể nhấn **⏸ / ▶** ngay trên từng dòng profile để Pause/Resume riêng lẻ

### Gán ảnh cho profile
Nhấn **⚙️** cạnh tên profile → **🖼 Chọn ảnh** → chọn ảnh JPG/JPEG/PNG/WEBP/GIF (tối đa 10 MB). Ảnh sẽ được lưu vào `<dataRoot>\Images\`.

---

## ⚡ Tính năng & Tối ưu v2

### Nhẹ & ổn định
- **Không còn Electron** — controller dùng Node.js HTTP + SSE thuần (~25–35 MB RAM); đóng tab trình duyệt không làm dừng bot.
- **Đa luồng cô lập** — mỗi profile chạy 1 tiến trình con riêng, stagger khởi động 30 giây/profile.
- **Event-driven sleep** — ngủ giữa các bài/vòng không polling CPU, bấm Stop phản hồi tức thì.
- **Tái tạo tab định kỳ** — tự tạo tab mới và đóng tab cũ mỗi 12 bài để xả bộ nhớ renderer trước khi Facebook kịp OOM crash.
- **Chặn tài nguyên nặng & telemetry** — abort `media`, `font`, `ping`, video stream và analytics request không ảnh hưởng giao diện.
- **Smart comment box** — tìm trigger cả tiếng Việt lẫn tiếng Anh, gom kiểm tra DOM trong 1 lần `evaluate`, loại trừ Messenger dock.
- **Scoped block detection** — dùng `textContent` trong container chính thay vì `document.body.innerText` để tránh layout reflow.
- **Anti-detection** — stealth script ẩn `navigator.webdriver`, mock plugins/chrome object, WebGL renderer, random viewport và human-like scroll.
- **Auto detect session hết hạn** — dừng ngay và báo lỗi nếu bị đăng xuất/checkpoint.
- **Retry với backoff** — lỗi fetch Sheet thử lại tối đa 5 lần (2→4→6→...30 phút).
- **Fail tracking 2 vòng** — fail 2 vòng liên tiếp mới ghi `FAIL` lên Sheet.
- **Đồng bộ cấu hình trên server** — `settings.json` lưu trên máy host, sẵn sàng cho mô hình nhiều người điều khiển qua reverse proxy/tunnel sau này.

---

## 🔄 Luồng hoạt động

```
Khởi động worker
      ↓
Fetch data từ Google Sheet (reset BLOCK memory nếu sang ngày mới)
      ↓
Mở Chrome (headless: false) → Check session
      ↓
Lặp qua từng link:
  → Bỏ qua nếu link đang trong danh sách BLOCK hôm nay
  → Tái tạo tab mỗi 12 bài để xả RAM
  → Scroll ngẫu nhiên mô phỏng người dùng + đóng chat popup
  → Tìm ô comment (tiếng Việt & tiếng Anh, loại trừ Messenger)
  → Upload ảnh (nếu có) + gõ comment + gửi
  → Ghi nhớ FAIL / báo BLOCK lên Sheet
  → Nghỉ ngẫu nhiên (minPost–maxPost giây)
      ↓
Đóng Chrome, giải phóng RAM
      ↓
Ngủ 30–90 phút → lặp lại
```

---

## 🌐 Public Web UI qua Cloudflare Tunnel & Phân quyền Email

Bạn có thể dùng luôn `cloudflared` trên máy Ubuntu (`192.168.1.11`) để forward ra tên miền và trỏ về máy Windows chạy bot (`192.168.1.99:3456`):

```
Người dùng (Internet)
  → Cloudflare Access (xác thực email)
  → Ubuntu (192.168.1.11 – cloudflared)
  → Windows (192.168.1.99:3456 – FB Automation v2)
```

### 1. Cấu hình `src/config.json` trên máy Windows
```json
{
    "dataRoot": "C:\\Playwright",
    "host": "192.168.1.99",
    "port": 3456,
    "adminEmails": ["admin@gmail.com"],
    "trustedProxyIps": ["192.168.1.11"],
    "allowLocalAdmin": true
}
```

### 2. Mở Firewall Windows chỉ cho máy Ubuntu
Chạy PowerShell (Run as Administrator) trên máy Windows:
```powershell
New-NetFirewallRule -DisplayName "FB Automation from Ubuntu Tunnel" -Direction Inbound -Protocol TCP -LocalPort 3456 -RemoteAddress 192.168.1.11 -Action Allow
```

### 3. Thêm ingress trên Cloudflare Tunnel (`192.168.1.11`)
Trỏ subdomain (VD: `fb-bot.yourdomain.com`) về `http://192.168.1.99:3456` và bật **Cloudflare Access** (Zero Trust) cho phép các email được duyệt đăng nhập.

### 4. Phân quyền theo email (`Cf-Access-Authenticated-User-Email`)
- **Admin** (mở trực tiếp tại `127.0.0.1` khi `allowLocalAdmin: true`, hoặc email nằm trong `adminEmails`): toàn quyền quản lý profile, proxy, ảnh, gán `ownerEmail`, chỉnh cài đặt chung, Start/Stop/Pause/Resume, mở Chrome thủ công và xem toàn bộ log.
- **User thường** (email đã xác thực qua Cloudflare Access nhưng không nằm trong `adminEmails`):
  - Chỉ nhìn thấy profile có `ownerEmail` khớp với email của họ (không thấy proxy, đường dẫn file, `webAppUrl`, `dataRoot` hay profile của người khác).
  - Chỉ được chỉnh **khung giờ chạy (`startTime`–`endTime`) và thời gian nghỉ (`minPost`–`maxPost`)** của profile đó — cập nhật nóng (hot-update) ngay cho worker đang chạy.
  - Chỉ xem trạng thái và log của profile mình phụ trách.

---

## 📋 Cấu hình mặc định

| Tham số | Mô tả | Mặc định |
|---|---|---|
| `dataRoot` | Thư mục lưu dữ liệu Chrome, ảnh, log, cấu hình | `C:\Playwright` |
| `host` | Địa chỉ IP server lắng nghe (`127.0.0.1` nội bộ hoặc IP LAN / `0.0.0.0`) | `127.0.0.1` |
| `port` | Cổng HTTP cho Web UI | `3456` |
| `adminEmails` | Danh sách email Admin (toàn quyền) | `[]` |
| `trustedProxyIps` | IP reverse proxy / `cloudflared` được tin cậy gửi header Cloudflare Access | `["192.168.1.11"]` |
| `allowLocalAdmin` | Cho phép mở `127.0.0.1` trên máy host với quyền Admin khi không có header CF | `true` |
| Giờ bắt đầu | Giờ bot bắt đầu hoạt động (global) | `06:45` |
| Giờ kết thúc | Giờ bot dừng (hỗ trợ overnight, global) | `00:30` |
| Nghỉ min (giây) | Thời gian nghỉ tối thiểu giữa 2 post (global) | `180` |
| Nghỉ max (giây) | Thời gian nghỉ tối đa giữa 2 post (global) | `360` |

---

## 🔐 Bảo mật

- Server mặc định chỉ lắng nghe trên `127.0.0.1` (nội bộ máy chạy bot).
- Khi mở qua LAN cho `cloudflared`, mọi request từ IP ngoài `trustedProxyIps` bị chặn (`403`), và request từ proxy thiếu header `Cf-Access-Authenticated-User-Email` bị từ chối (`401`).
- Thông tin proxy lưu plain text trong `profiles.json` — không chia sẻ file này. API và SSE cho user thường luôn lọc bỏ toàn bộ thông tin proxy, đường dẫn file local, `webAppUrl` và `config.json`.
- Mỗi profile có thư mục Chrome riêng, session hoàn toàn tách biệt.
- Mọi tên profile đều được escape HTML và xử lý bằng event delegation trên UI.
