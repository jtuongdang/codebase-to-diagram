# Codebase to Diagram

**Tìm chỗ frontend, API, database và Docker Compose không còn khớp nhau, và vẽ ra đúng chỗ đứt.**

[English](README.md)

![Ba chỗ đứt trong một cửa hàng mẫu: truy vấn đọc cột đã đổi tên, màn hình gọi route không tồn tại, API kết nối tới host không phải service](docs/broken-shop.vi.svg)

Từng phần của cửa hàng này đều biên dịch được và nhìn riêng thì đều ổn. Nó vẫn hỏng ở ba chỗ, vì hai đầu của mỗi liên kết nằm ở hai file, hai ngôn ngữ khác nhau.

```bash
npx codebase-to-diagram check . --lang vi
```

Công cụ chạy offline, không cần AI hay API key, và không bao giờ chạy mã của repo được quét.

> Gói chưa có trên npm. Trong lúc chờ, hãy clone repo này, chạy `npm ci --ignore-scripts && npm run build`, rồi dùng `node dist/cli.js` thay cho `npx codebase-to-diagram`.

## Kiểm tra những gì

| Liên kết | Lỗi được báo |
|---|---|
| Frontend → API | Không có route, sai method, đường dẫn chạy qua Vite nhưng hỏng khi qua nginx |
| API → database | Thiếu bảng hoặc cột, `INSERT` dư giá trị, kể cả cột đã bị migration sau đổi tên hoặc xóa |
| Container | Host hoặc `depends_on` không phải service, biến bắt buộc lúc khởi động mà Compose không khai báo |

Công cụ lần theo code đúng như cách người ta viết: hàm bọc request, `axios.create`, props truyền qua component, `lazy()`, prefix `MapGroup` truyền qua nhiều file, rewrite của nginx. SQL được đọc bằng chính parser của PostgreSQL.

## Có tin được không?

Công cụ hay báo nhầm sẽ sớm bị tắt, nên mỗi liên kết nhận một trong ba kết luận:

- **Đứt**: không có giá trị hợp lý nào của phần chưa biết làm hai bên khớp nhau.
- **Đã xác minh**: tìm thấy cả hai đầu, kèm file và dòng.
- **Chưa chắc chắn**: có phần chỉ biết khi chạy. Phần này được đếm và giải thích, không bao giờ bị báo là lỗi.

Đo trên hai ứng dụng ASP.NET Core thật đang chạy tốt: xác minh được 113/117 lời gọi và 149/153 câu SQL, không báo nhầm lần nào. Sau đó chọn mẫu một số route và cột, phá từng chỗ một trên bản sao:

| Chỗ bị phá | Tìm ra |
|---|---|
| Đổi tên route | 38/38 |
| Đổi HTTP method | 20/20 |
| Đổi tên cột | 19/20 |

Cột bị sót là cột không câu truy vấn nào nhắc tên. Đây là mẫu nhỏ, cùng một kiểu dự án. Với repo của bạn có thể còn chỗ chưa tốt, hãy [báo lại](https://github.com/jtuongdang/codebase-to-diagram/issues).

## Dùng trong pull request

```yaml
- uses: actions/checkout@v4
- uses: jtuongdang/codebase-to-diagram@main
  with: { lang: vi }
```

Lỗi hiện ngay trên dòng gây ra nó. Nếu dự án đã có sẵn lỗi, chạy `c2d accept` rồi commit `c2d.baseline.json`; từ đó chỉ lỗi mới làm hỏng lượt kiểm tra.

## Dùng với trợ lý lập trình

```bash
npx skills add jtuongdang/codebase-to-diagram
```

Rồi hỏi *"frontend còn khớp với API không?"*. Trợ lý chạy công cụ và giải thích kết quả. Phần kết luận và phần vẽ do công cụ làm, nên hình luôn giống nhau.

## Đọc được những gì

| | Kiểm tra được | Chưa kiểm tra |
|---|---|---|
| Phía gọi | JavaScript, TypeScript: fetch, axios, ky, Angular `HttpClient`, jQuery, `XMLHttpRequest` | Client sinh tự động, RTK Query, ứng dụng di động |
| API | ASP.NET Core (minimal và controller), Spring, FastAPI | Express, NestJS, Next.js, Flask, Django, Go, Rails, Laravel... |
| Database | Script PostgreSQL, snapshot EF Core, SQL trong C#, Java, Python, JS, TS | SQL Server, MySQL. Chưa kiểm tra truy vấn ORM |
| Môi trường chạy | Docker Compose, nginx, proxy của Vite, Angular, webpack | Kubernetes, Terraform |

Gặp backend, ORM hoặc loại SQL chưa đọc được, công cụ hạ mức chắc chắn chứ không đoán.

Các lệnh và cấu hình: xem [README tiếng Anh](README.md#commands). Giấy phép MIT.
