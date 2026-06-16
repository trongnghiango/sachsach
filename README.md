# sachsach - Hệ thống Tự động hóa Chuyển đổi & Làm sạch Sách (PDF/EPUB -> Markdown)

`sachsach` là một pipeline tự động hóa khép kín giúp chuyển đổi các định dạng sách điện tử (PDF, EPUB) sang Markdown chất lượng cao, đồng thời sử dụng **TypeScript (Bun)**, **Regex Engine** và **Gemini API** để tự động làm sạch các lỗi định dạng chuyển đổi (Calibre tags, class styles, liên kết nội bộ lỗi, footnote vỡ) thông qua vòng lặp phản hồi tự nâng cấp (Self-Improving Loop).

---

## 1. Yêu cầu hệ thống & Cài đặt (Prerequisites)

Để chạy được công cụ này, hệ thống của bạn cần cài đặt các công cụ sau:

### 1.1. Bun Runtime
`sachsach` được viết bằng TypeScript và chạy trực tiếp trên Bun (không cần biên dịch). Cài đặt Bun bằng lệnh:
```bash
curl -fsSL https://bun.sh/install | bash
```

### 1.2. Công cụ chuyển đổi hệ thống (Calibre & Pandoc)
Quy trình chuyển đổi PDF/EPUB sang Markdown phụ thuộc vào Calibre (`ebook-convert`) và Pandoc.
*   **Arch Linux:**
    ```bash
    sudo pacman -S calibre pandoc
    ```
*   **Debian/Ubuntu:**
    ```bash
    sudo apt update && sudo apt install calibre pandoc
    ```
*   **macOS:**
    ```bash
    brew install calibre pandoc
    ```

---

## 2. Cấu hình (Configuration)

Tạo tệp `.env` ở thư mục gốc của dự án và điền API Key của Gemini:
```env
GEMINI_API_KEY=your_gemini_api_key_here
```
*(Lưu ý: Tệp `.env` đã được cấu hình trong `.gitignore` để tránh bị đẩy lên Git công khai).*

---

## 3. Hướng dẫn sử dụng (Usage)

Chạy bộ điều phối chính `sachsach.ts` bằng Bun, truyền vào đường dẫn tệp sách gốc (PDF/EPUB/MD) và tên tệp đầu ra mong muốn:

```bash
bun sachsach.ts <input_file> <output_file.md>
```

**Ví dụ:**
```bash
bun sachsach.ts ~/Downloads/lao-tu-dao-duc-kinh.pdf cuon-sach-clean.md
```

### Cơ chế hoạt động của Pipeline:
1.  **Convert Phase:** Nếu đầu vào là `.pdf` hoặc `.epub`, hệ thống tự động gọi Calibre và Pandoc để chuyển đổi sang Markdown thô (`_raw.md`).
2.  **Clean Phase:** Nạp tệp quy tắc regex `clean_rules.json` và áp dụng tuần tự lên tài liệu, đồng thời chạy thuật toán heuristic để tái cấu trúc và nối lại các dòng văn bản bị ngắt dòng sai vị trí (do toạ độ dòng của PDF).
3.  **LLM Verification Loop:** Trích xuất thông minh 3 mẫu đại diện (đầu, giữa, cuối sách), gửi lên Gemini API kiểm định. Nếu phát hiện rác định dạng mới, LLM tự động sinh ra quy tắc regex mới cập nhật ngược lại vào `clean_rules.json` và chạy lại quy trình làm sạch (tối đa 3 vòng lặp).

---

## 4. Cơ chế tự xử lý tình huống & Lỗi (Troubleshooting & Self-Healing)

`sachsach` được lập trình phòng thủ chặt chẽ để tự động vượt qua các lỗi hệ thống thường gặp:

### 4.1. Lỗi xung đột môi trường ảo Python (`ModuleNotFoundError: No module named 'msgpack'`)
*   **Tình huống:** Khi bạn kích hoạt một Python Virtualenv (`.venv`) trong shell (hoặc qua `direnv`), lệnh gọi Calibre (`ebook-convert` sử dụng shebang `#!/usr/bin/env python3`) sẽ bị trỏ nhầm vào Python của virtualenv - nơi không cài sẵn thư viện hệ thống như `msgpack`.
*   **Tự xử lý:** `sachsach.ts` tự động phát hiện và **làm sạch môi trường chạy** (loại bỏ các thư mục `.venv/bin` khỏi biến `PATH` và xóa các biến `VIRTUAL_ENV`/`PYTHONPATH`) trước khi gọi Calibre, giúp chương trình luôn sử dụng Python hệ thống gốc và chạy ổn định.

### 4.2. Lỗi bùng nổ Token khi tài liệu bị mất định dạng xuống dòng
*   **Tình huống:** Nếu một quy tắc dọn dẹp vô tình xoá sạch các ký tự xuống dòng (`\n`), cả cuốn sách sẽ biến thành một dòng duy nhất. Hàm lấy mẫu nếu chỉ đếm dòng sẽ gửi toàn bộ cuốn sách (hàng trăm ngàn tokens) lên LLM làm nghẽn/treo hệ thống và tốn chi phí.
*   **Tự xử lý (Active Token Safeguard):** 
    1.  *Line Truncation:* Tự động cắt ngắn mọi dòng dài hơn 150 ký tự trong mẫu gửi đi.
    2.  *Character Slicing Fallback:* Nếu số dòng của tài liệu quá ít (< 15 dòng), hệ thống tự động chuyển sang cơ chế cắt lát theo chỉ mục ký tự (lấy 2000 ký tự đầu, giữa, cuối) thay vì đếm dòng.
    3.  *Hard Cap:* Giới hạn cứng tải trọng mẫu không vượt quá 10,000 ký tự. Hệ thống sẽ **tự động huỷ bỏ tiến trình trước khi gọi API** nếu phát hiện chuỗi mẫu vượt quá 11,000 ký tự để bảo vệ tài khoản của bạn.

### 4.3. Lỗi vượt quá hạn mức API của Gemini (HTTP 429 - Rate Limit Exceeded)
*   **Tình huống:** Nếu bạn sử dụng tài khoản Free Tier và gọi API quá số lượt giới hạn trong ngày (ví dụ: 20 requests/ngày).
*   **Tự xử lý:** Hệ thống bắt lỗi `429` (hoặc các lỗi mạng `503` tạm thời), in ra cảnh báo và **thoát vòng lặp LLM một cách an toàn**. Tệp Markdown cuối cùng vẫn được xuất ra thành công dựa trên bộ quy tắc hiện tại trong `clean_rules.json` mà không làm crash hay mất dữ liệu sách của bạn.
