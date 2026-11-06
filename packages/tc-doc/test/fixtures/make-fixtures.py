"""Generate the synthetic TC document fixtures (fictional notes web app).

Run from anywhere: python3 make-fixtures.py  (needs openpyxl, python-docx)
The files are committed; rerun only to change them. Written by openpyxl / python-docx on purpose,
so the reader is tested on files it did not write itself (shared strings, real merges).
"""
from pathlib import Path

from docx import Document
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font

OUT = Path(__file__).parent
WRAP = Alignment(wrap_text=True, vertical="top")


def block_xlsx():
    wb = Workbook()
    cover = wb.active
    cover.title = "Cover"
    cover["Q24"], cover["R24"] = "버전 :", "v0.1"
    cover.merge_cells("R24:U24")
    rev = wb.create_sheet("Revision History")
    rev["B2"] = "Revision History"
    rev.merge_cells("B2:E2")
    for i, h in enumerate(["Version", "Date", "Author", "Changes"]):
        rev.cell(4, 2 + i, h)
    for i, v in enumerate(["v0.1", "2026-10-01", "QA", "Initial draft"]):
        rev.cell(5, 2 + i, v)
    res = wb.create_sheet("Test Result")
    res["B3"] = "Test Result"
    for i, h in enumerate(["메모장", "Pass", "Fail", "N/A", "합계"]):
        res.cell(5, 2 + i, h)

    lst = wb.create_sheet("TC List")
    lst["B1"] = "Notes Web Test Procedure"
    lst.merge_cells("B1:H1")
    for i, h in enumerate(["Item", "Category", "TC ID", "TC Title", "화면 정보", "Result", "Remarks"]):
        lst.cell(3, 2 + i, h)
    rows = [
        ("NOTE-01", "새 메모 만들기", "편집 > 새 메모"),
        ("NOTE-02", "메모 저장 확인", "편집 > 저장\n편집 > 목록"),
        ("NOTE-03", "메모 삭제", "편집 > 삭제"),
        ("SHARE-01", "공유 링크 만들기", "공유 > 링크"),
    ]
    for i, (tc_id, title, screen) in enumerate(rows):
        lst.cell(4 + i, 1, i + 1)
        lst.cell(4 + i, 4, tc_id)
        lst.cell(4 + i, 5, title)
        lst.cell(4 + i, 6, screen).alignment = WRAP
    lst["B4"] = "Web"
    lst.merge_cells("B4:B7")
    lst["C4"] = "Editor"
    lst.merge_cells("C4:C6")  # category merged vertically
    lst["C7"] = "Sharing"

    def block(ws, top, category, tc_id, title, desc, pre, steps, trailing=2):
        ws.cell(top, 2, "Category"); ws.merge_cells(start_row=top, start_column=2, end_row=top, end_column=3)
        ws.cell(top, 4, category)
        ws.cell(top, 5, "TC Description"); ws.merge_cells(start_row=top, start_column=5, end_row=top, end_column=6)
        ws.cell(top + 1, 2, "TC ID"); ws.merge_cells(start_row=top + 1, start_column=2, end_row=top + 1, end_column=3)
        ws.cell(top + 1, 4, tc_id)
        ws.cell(top + 1, 5, desc); ws.merge_cells(start_row=top + 1, start_column=5, end_row=top + 1, end_column=6)
        ws.cell(top + 2, 2, "TC Title"); ws.merge_cells(start_row=top + 2, start_column=2, end_row=top + 2, end_column=3)
        ws.cell(top + 2, 4, title)
        ws.cell(top + 2, 5, "Pre-condition")
        ws.cell(top + 2, 6, "Result")
        ws.cell(top + 3, 2, "Author"); ws.merge_cells(start_row=top + 3, start_column=2, end_row=top + 3, end_column=3)
        ws.cell(top + 3, 4, "QA")
        ws.cell(top + 3, 5, pre).alignment = WRAP
        ws.cell(top + 3, 6, "Pass")
        h = top + 4
        ws.cell(h, 2, "No.")
        ws.cell(h, 3, "Procedure"); ws.merge_cells(start_row=h, start_column=3, end_row=h, end_column=4)
        ws.cell(h, 5, "Expected Result")
        ws.cell(h, 6, "Remarks")
        r = h + 1
        for no, action, expected in steps:
            ws.cell(r, 2, no)
            ws.cell(r, 3, action); ws.merge_cells(start_row=r, start_column=3, end_row=r, end_column=4)
            if expected:
                ws.cell(r, 5, expected).alignment = WRAP
            r += 1
        last = steps[-1][0] if steps else 0
        for k in range(trailing):  # numbered rows left empty, as in the QA form
            ws.cell(r, 2, last + 1 + k)
            ws.merge_cells(start_row=r, start_column=3, end_row=r, end_column=4)
            r += 1
        return r + 2  # blank rows between blocks

    login = "메모장 웹에 로그인한 상태"
    ed = wb.create_sheet("Editor")
    ed["B1"] = "Notes Web Test Procedure"
    ed.merge_cells("B1:H1")
    top = block(ed, 3, "Editor", "NOTE-01", "새 메모 만들기", "새 메모를 만들 수 있다.", login, [
        (1, "메모 목록 화면을 연다.", "메모 목록이 보인다."),
        (2, "'새 메모' 버튼을 누른다.", "빈 편집기가 열린다."),
        (3, "제목에 '장보기'를 입력한다.", None),
    ])
    top = block(ed, top, "Editor", "NOTE-02", "메모 저장 확인", "저장한 메모가 목록에 남는다.", login + "\n비밀번호: abcd1234", [
        (1, "본문에 '우유, 빵'을 입력한다.", "입력한 글자가 보인다."),
        (2, "저장 버튼을 누른다.", "'저장됨' 문구가 잠깐 보인다.\n목록 맨 위에 '장보기'가 보인다."),
    ])
    block(ed, top, "Editor", "NOTE-03", "메모 삭제", "메모를 지울 수 있다.", login, [], trailing=3)
    sh = wb.create_sheet("Sharing")
    sh["B1"] = "Notes Web Test Procedure"
    sh.merge_cells("B1:H1")
    block(sh, 3, "Sharing", "SHARE-01", "공유 링크 만들기", "읽기 전용 공유 링크를 만든다.", "메모가 1개 이상 있는 상태", [
        (1, "메모를 연다.", "메모 본문이 보인다."),
        (2, "'공유' 메뉴를 누른다.", "공유 창이 열린다."),
        (2, "'링크 복사'를 누른다.", "'복사됨' 알림이 보인다."),
        (4, "공유 창을 닫는다.", None),
    ])
    wb.save(OUT / "block.xlsx")


TABLE_HEADER = ["TC ID", "제목", "분류", "사전 조건", "절차", "기대 결과"]
TABLE_ROWS = [
    ["T-01", "검색", "목록", "메모가 3개 있는 상태", "검색창에 '우유'를 입력한다.", "'장보기' 메모만 보인다."],
    ["T-01", "", "", "", "검색어를 지운다.", "메모 3개가 다시 보인다."],
    ["", "", "", "", "검색창에 'zzz'를 입력한다.", "'결과 없음'이 보인다."],
    ["T-02", "정렬", "목록", "메모가 3개 있는 상태", "1. 정렬 메뉴를 연다.\n2. '제목순'을 고른다.\n3. 정렬 메뉴를 닫는다.", "1. 정렬 항목이 보인다.\n2. 제목 가나다순으로 바뀐다."],
    ["T-03", "로그아웃, 다시 로그인", "계정", "", "1. 프로필 메뉴를 연다.\n2. '로그아웃'을 누른다.", "로그인 화면이 보인다."],
]


def table_files():
    import csv

    with open(OUT / "table.csv", "w", encoding="utf-8-sig", newline="") as f:
        csv.writer(f).writerows([TABLE_HEADER, *TABLE_ROWS])
    with open(OUT / "table-cp949.csv", "w", encoding="cp949", newline="") as f:
        csv.writer(f).writerows([TABLE_HEADER, *TABLE_ROWS])

    wb = Workbook()
    ws = wb.active
    ws.title = "TCs"
    ws.append(["No."] + TABLE_HEADER)
    for i, row in enumerate(TABLE_ROWS):
        ws.append([i + 1] + row)
    # T-01 spans rows 2-4 with the ID merged vertically instead of repeated
    ws["B3"] = None
    ws.merge_cells("B2:B4")
    for row in ws.iter_rows():
        for c in row:
            c.alignment = WRAP
    ws["A1"].font = Font(bold=True)
    wb.save(OUT / "table.xlsx")


def docx_file():
    doc = Document()
    doc.add_heading("메모장 웹 테스트 케이스", 1)
    doc.add_paragraph("아래 표는 공유 기능 TC 이다.")
    t = doc.add_table(rows=5, cols=5)
    for i, h in enumerate(["TC ID", "TC Title", "No.", "Procedure", "Expected Result"]):
        t.cell(0, i).text = h
    data = [
        ["D-01", "링크 열기", "1", "공유 링크를 새 창에서 연다.", "메모가 읽기 전용으로 보인다."],
        ["", "", "2", "본문을 누른다.", "편집되지 않는다."],
        ["D-02", "링크 끄기", "1", "공유 창에서 '링크 끄기'를 누른다.", "링크가 사라진다."],
        ["", "", "2", "예전 링크를 연다.", "'열 수 없는 링크' 문구가 보인다."],
    ]
    for r, row in enumerate(data, start=1):
        for c, v in enumerate(row):
            t.cell(r, c).text = v
    # vertical merges (vMerge) for ID and title, like a hand-made Word table
    for c in (0, 1):
        t.cell(1, c).merge(t.cell(2, c))
        t.cell(3, c).merge(t.cell(4, c))
    doc.add_paragraph("끝.")
    doc.save(OUT / "table.docx")


if __name__ == "__main__":
    block_xlsx()
    table_files()
    docx_file()
