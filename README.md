# TinyASR Web — Trải nghiệm STT Tiếng Việt offline trên trình duyệt

Ứng dụng web tĩnh (không cần backend, không cần GPU) dùng mô hình **TinyASR** (~35 MB) của Telegram chạy 100% trên trình duyệt bằng WebAssembly.

## Tính năng
- **Ghi âm trực tiếp (Streaming)** từ micro và hiển thị văn bản theo thời gian thực.
- **Kéo thả tệp âm thanh / video** (MP3, WAV, M4A, MP4…) để gỡ băng hoàn toàn trên máy.
- **Mặc định Tiếng Việt** (`vi.tzf.gz`, ~35 MB), hỗ trợ chuyển nhanh sang Tiếng Anh (`en-ru-uk.tzf.gz`).
- **Bấm vào từng từ** để phát lại đúng mốc thời gian tương ứng.
- **Xuất kết quả** nhanh ra `.TXT`, phụ đề `.SRT`, hoặc lưu bản ghi âm `.WAV`.

## Cách chạy trên máy cá nhân
Do trình duyệt yêu cầu ngữ cảnh bảo mật (`localhost` hoặc HTTPS) để mở Micro và chạy Service Worker, bạn cần phục vụ thư mục này qua một HTTP server cục bộ:

```bash
# Cách 1: Dùng Python
python3 -m http.server 8000

# Cách 2: Dùng Node.js
npx serve .
```

Sau đó mở `http://localhost:8000` trên trình duyệt.

## Triển khai miễn phí (HTTPS)
Chỉ cần đẩy thư mục này lên **GitHub Pages**, **Cloudflare Pages**, hoặc **Vercel** — không cần bước build.
