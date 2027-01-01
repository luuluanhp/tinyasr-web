---
description: Quy trình bắt buộc trước khi sửa mã nguồn và sau khi publish.
---

# Quy trình làm việc bắt buộc

1. **Luôn đưa kế hoạch trước khi sửa đổi:**
   - Trước khi chỉnh sửa, tạo mới hoặc xóa bất kỳ tệp mã nguồn/cấu hình nào, luôn trình bày kế hoạch ngắn gọn (nêu rõ tệp sẽ sửa, nội dung thay đổi và lý do).
   - Chỉ bắt đầu sửa đổi sau khi người dùng xác nhận đồng ý.

2. **Luôn kiểm thử sau khi publish xong:**
   - Trước khi đẩy bản mới: kiểm tra cú pháp và chạy test cơ bản tại local.
   - Sau khi publish/deploy (ví dụ Cloudflare Workers): luôn thực hiện kiểm thử xác nhận trên bản đã triển khai (kiểm tra giao diện, console errors, tính năng chính và API) trước khi báo hoàn tất.
