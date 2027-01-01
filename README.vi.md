# Codebase to Diagram

[![Phiên bản npm](https://img.shields.io/npm/v/codebase-to-diagram.svg?logo=npm)](https://www.npmjs.com/package/codebase-to-diagram)
[![Lượt tải npm trong 30 ngày qua](https://img.shields.io/npm/dm/codebase-to-diagram.svg)](https://www.npmjs.com/package/codebase-to-diagram)
[![Tổng lượt tải npm từ ngày phát hành](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fjtuongdang%2Fcodebase-to-diagram%2Fbadges%2Fnpm-downloads.json)](https://www.npmjs.com/package/codebase-to-diagram)
[![Số sao trên GitHub](https://img.shields.io/github/stars/jtuongdang/codebase-to-diagram.svg?style=flat&logo=github)](https://github.com/jtuongdang/codebase-to-diagram/stargazers)
[![Trạng thái CI trên nhánh main](https://github.com/jtuongdang/codebase-to-diagram/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/jtuongdang/codebase-to-diagram/actions/workflows/ci.yml)

**Tìm chỗ frontend, API, database và Docker Compose không còn khớp nhau, và vẽ ra đúng chỗ đứt.**

[English](README.md)

![Ba chỗ đứt trong một cửa hàng mẫu: truy vấn đọc cột đã đổi tên, màn hình gọi route không tồn tại, API kết nối tới host không phải service](docs/broken-shop.vi.svg)

Từng phần của cửa hàng này đều biên dịch được và nhìn riêng thì đều ổn. Nó vẫn hỏng ở ba chỗ, vì hai đầu của mỗi liên kết nằm ở hai file, hai ngôn ngữ khác nhau.

```bash
npx codebase-to-diagram check . --lang vi
```

Công cụ chạy offline, không cần AI hay API key, và không bao giờ chạy mã của repo được quét.

Yêu cầu Node.js 22 trở lên. Để dùng lệnh `c2d` ở mọi thư mục, chạy `npm install -g codebase-to-diagram`.

## Kiểm tra những gì

| Liên kết | Lỗi được báo |
|---|---|
| Frontend → API | Không có route, sai method, đường dẫn chạy qua Vite nhưng hỏng khi qua nginx |
| API → database | Thiếu bảng hoặc cột, `INSERT` dư giá trị, kể cả cột đã bị migration sau đổi tên hoặc xóa |
| Container | Host hoặc `depends_on` không phải service, biến bắt buộc lúc khởi động mà Compose không khai báo |

Công cụ lần theo code đúng như cách người ta viết: hàm bọc request, `axios.create`, props truyền qua component, `lazy()`, prefix `MapGroup` và router Express truyền qua nhiều file, rewrite của nginx. PostgreSQL được đọc bằng chính parser của nó, SQL Server bằng một bộ đọc T-SQL nhỏ, gặp cú pháp lạ thì báo "chưa chắc chắn".

## Có tin được không?

Công cụ hay báo nhầm sẽ sớm bị tắt, nên mỗi liên kết nhận một trong ba kết luận:

- **Đứt**: không có giá trị hợp lý nào của phần chưa biết làm hai bên khớp nhau.
- **Đã xác minh**: tìm thấy cả hai đầu, kèm file và dòng.
- **Chưa chắc chắn**: có phần chỉ biết khi chạy. Phần này được đếm và giải thích, không bao giờ bị báo là lỗi.

Đo trên hai ứng dụng ASP.NET Core thật đang chạy tốt: xác minh được 112/117 lời gọi và 149/153 câu SQL, không báo nhầm lần nào. Sau đó phá từng chỗ một: mọi route có màn hình gọi tới, và một số cột chọn mẫu:

| Chỗ bị phá | Tìm ra |
|---|---|
| Đổi tên route | 76/77 |
| Đổi HTTP method | 80/81 |
| Đổi tên cột | 19/20 |

Ứng dụng thứ ba viết bằng Java trên SQL Server thì không lành như vậy. Trong 784 câu SQL có 728 câu kiểm tra được, và lộ ra 14 bảng, cột không tồn tại. Từng cái đã được xác nhận bằng cách tìm riêng trong các script: không chỗ nào tạo ra chúng. Thử đổi tên từng cột trong bộ nhớ thì bắt được 39/40, cái còn lại là cột không câu SQL nào dùng.

Express được đo trên hai backend mã nguồn mở là [node-express-boilerplate](https://github.com/hagopj13/node-express-boilerplate) và [một bản RealWorld](https://github.com/gothinkster/node-express-realworld-example-app). Cả 34 route đều được đọc đúng. Hai dự án này không có frontend nên lời gọi lấy từ test và chú thích của chính họ. Trong 33 lời gọi có 2 chỗ ghi sai đường dẫn, và cả hai đều bị phát hiện. Sau đó đổi lần lượt từng từ cố định và từng method mà lời gọi cần tới: 69/74 được báo là chỗ đứt, 5 còn lại được báo "chưa chắc chắn".

Cột bị sót là cột không câu truy vấn nào nhắc tên. Đây là mẫu nhỏ, cùng một kiểu dự án. Với repo của bạn có thể còn chỗ chưa tốt, hãy [báo lại](https://github.com/jtuongdang/codebase-to-diagram/issues).

## Bảo mật và dữ liệu

Sau khi cài, CLI phân tích trên máy và không gửi mã nguồn đi. npm có thể tải gói khi bạn chạy npx. Lệnh `explain` chỉ ra tệp, số dòng và bằng chứng đã trích lọc. Báo cáo vẫn có thể chứa đường dẫn, tên dịch vụ, route và cấu trúc cơ sở dữ liệu. Hãy kiểm tra trước khi chia sẻ log, JSON hoặc SVG.

Trên CI, đặt quyền `contents: read`, dùng runner riêng cho mỗi lượt và giữ thông tin đăng nhập môi trường triển khai ngoài job kiểm tra. Xem [chính sách bảo mật](SECURITY.md) và [giấy phép thư viện](THIRD_PARTY_NOTICES.md).

## Dùng trong pull request

```yaml
- uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6
  with: { persist-credentials: false }
- uses: jtuongdang/codebase-to-diagram@2b2e620142739c7bcc4ff6176388e851d3615538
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
| API | ASP.NET Core (minimal và controller), Spring, FastAPI, Express 4 và 5 | NestJS, Next.js, Flask, Django, Go, Rails, Laravel... |
| Database | Script PostgreSQL và SQL Server, snapshot EF Core, SQL trong C#, Java, Python, JS, TS | MySQL, SQLite, Oracle. Chưa kiểm tra thân stored procedure và truy vấn ORM |
| Môi trường chạy | Docker Compose, nginx, proxy của Vite, Angular, webpack | Kubernetes, Terraform |

Gặp backend, ORM hoặc loại SQL chưa đọc được, công cụ hạ mức chắc chắn chứ không đoán.

Các lệnh và cấu hình: xem [README tiếng Anh](README.md#commands). Giấy phép MIT.
