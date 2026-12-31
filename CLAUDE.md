# Codebase to Diagram

CLI tìm chỗ các tầng của một repo không còn khớp nhau rồi vẽ chỗ đứt. Cách hoạt động: [docs/how-it-works.md](docs/how-it-works.md).

- **Lệnh**: `npm run typecheck`, `npm test`, `npm run build`, `npm run examples` (vẽ lại hình trong `docs/`). Chạy thử: `node src/cli.ts check examples/broken-shop`.
- **Không báo nhầm quan trọng hơn bắt được nhiều.** Còn một cách hiểu hợp lý khiến hai bên khớp thì phải là `unverified`, không phải lỗi. Nhưng im lặng cũng là lỗi: khi sửa phép so khớp, thử phá một route hoặc một cột rồi xem có bị bắt không.
- **Mỗi kết luận cần vị trí ở cả hai đầu** (`wants` và `has`). Mỗi lỗi sửa xong cần một test, cả ca đúng lẫn ca bẫy báo nhầm.
- **Không chạy mã của repo đầu vào**, không đọc nội dung `.env`, không gửi gì ra mạng.
- **Hình** do `src/draw.ts` bố trí và `problems()` trong `src/scene.ts` kiểm tra. Màu đỏ chỉ dành cho chỗ đứt.
- Không đưa tên hay dữ liệu của repo riêng vào test, tài liệu hoặc gói phát hành.
