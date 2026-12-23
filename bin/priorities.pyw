"""Desktop view of the active xsxk plan. All reads and writes go through the CLI."""
import json
import os
import sys
import tempfile
from pathlib import Path

from PyQt5.QtCore import QProcess, QRect, QSize, Qt, QTimer
from PyQt5.QtGui import QColor, QFont, QIcon, QPainter, QPen, QPixmap
from PyQt5.QtWidgets import (
    QAbstractItemView, QApplication, QFrame, QHBoxLayout, QLabel, QListWidget,
    QListWidgetItem, QMessageBox, QPushButton, QStyle, QStyledItemDelegate,
    QVBoxLayout, QWidget,
)

ROOT = Path(__file__).resolve().parent.parent
STATE = Path(os.environ.get("XSXK_STATE_DIR") or Path(tempfile.gettempdir()) / "xsxk-bot")
BLUE = "#3858df"
MUTED = "#67748b"
STATES = {
    "waiting": "等待中", "queued": "排队中", "active": "提交中",
    "switching": "切换中", "selected": "已选中", "already_selected": "已选中",
    "expired": "已截止", "aborted": "已停止", "recycling": "等待重试",
}


def app_icon():
    image = QPixmap(80, 80)
    image.fill(Qt.transparent)
    painter = QPainter(image)
    painter.setRenderHint(QPainter.Antialiasing)
    painter.setPen(Qt.NoPen)
    painter.setBrush(QColor(BLUE))
    painter.drawRoundedRect(0, 0, 80, 80, 22, 22)
    for i, width in enumerate((44, 33, 22)):
        painter.setBrush(QColor(255, 255, 255, 255 - 46 * i))
        painter.drawRoundedRect(18, 20 + i * 16, width, 8, 4, 4)
    painter.end()
    return QIcon(image)


class CourseRow(QStyledItemDelegate):
    def paint(self, painter, option, index):
        courses = self.parent()
        target = index.data(Qt.UserRole)
        row = index.row()
        width, height = option.rect.width(), option.rect.height()
        painter.save()
        painter.translate(option.rect.topLeft())
        painter.setRenderHint(QPainter.Antialiasing)
        if option.state & (QStyle.State_MouseOver | QStyle.State_Selected):
            painter.fillRect(0, 0, width, height, QColor("#f2f5ff"))
        painter.setPen(QColor("#edf0f5"))
        painter.drawLine(12, height - 1, width - 12, height - 1)

        def text(x, span, value, color, bold=False, center=False):
            font = QFont("Microsoft YaHei UI")
            font.setPixelSize(12 if center else 13)
            font.setBold(bold)
            painter.setFont(font)
            painter.setPen(QColor(color))
            value = painter.fontMetrics().elidedText(value, Qt.ElideRight, span)
            painter.drawText(QRect(x, 0, span, height), Qt.AlignCenter if center else
                             Qt.AlignLeft | Qt.AlignVCenter, value)

        middle = height // 2
        if not courses.locked:
            painter.setPen(Qt.NoPen)
            painter.setBrush(QColor("#b7c0d2"))
            for x in (12, 16):
                for y in (middle - 5, middle, middle + 5):
                    painter.drawEllipse(x, y, 2, 2)
        primary = row < courses.burst
        painter.setPen(Qt.NoPen)
        painter.setBrush(QColor("#e9eeff" if primary else "#eff1f5"))
        painter.drawRoundedRect(26, middle - 11, 30, 22, 6, 6)
        rank = row + 1 if courses.reordered else target["priority"]
        text(26, 30, str(rank), BLUE if primary else MUTED, True, True)
        text(67, width - 250, target["name"], "#1c273d")
        progress = courses.progress.get(target["id"], {})
        candidates = target["candidates"]
        current = next((c for c in candidates if c["clazzId"] == progress.get("clazzId")),
                       candidates[0])
        text(width - 176, 104, current.get("name") or current["clazzId"], MUTED)
        if courses.locked:
            status = progress.get("status", "waiting")
            color = {"selected": "#07825e", "already_selected": "#07825e",
                     "waiting": MUTED, "expired": "#b14d29", "aborted": "#b14d29"}.get(status, BLUE)
            text(width - 73, 68, STATES.get(status, "处理中"), color, True, True)
        else:
            for x, delta in ((width - 53, -1), (width - 23, 1)):
                enabled = 0 <= row + delta < courses.count()
                pen = QPen(QColor("#5e6d89" if enabled else "#d5dbe6"), 1.7)
                pen.setCapStyle(Qt.RoundCap)
                painter.setPen(pen)
                for side in (-1, 1):
                    painter.drawLine(x, middle + 2 * delta, x + 4 * side, middle - 2 * delta)
        painter.restore()


class Courses(QListWidget):
    def __init__(self):
        super().__init__()
        self.locked = True
        self.burst = 0
        self.progress = {}
        self.original = []
        self.reordered = False
        self.setItemDelegate(CourseRow(self))
        self.setDefaultDropAction(Qt.MoveAction)
        self.setMouseTracking(True)
        self.setVerticalScrollMode(QAbstractItemView.ScrollPerPixel)
        self.setHorizontalScrollBarPolicy(Qt.ScrollBarAlwaysOff)
        self.setDropIndicatorShown(True)
        self.setFrameShape(QFrame.NoFrame)

    def order(self):
        return [self.item(i).data(Qt.UserRole)["id"] for i in range(self.count())]

    def dirty(self):
        return self.order() != self.original

    def load(self, plan):
        self.clear()
        self.burst = plan["concurrency"]["initialBurstSize"]
        for target in plan["targets"]:
            item = QListWidgetItem()
            item.setSizeHint(QSize(0, 33))
            item.setData(Qt.UserRole, target)
            item.setData(Qt.AccessibleTextRole, target["name"])
            details = [target["name"]]
            for i, candidate in enumerate(target["candidates"]):
                label = "主选" if i == 0 else f"备选 {i}"
                details.append(f"{label}    {candidate.get('name') or ''}    {candidate['clazzId']}")
            item.setToolTip("\n".join(details))
            self.addItem(item)
        self.original = self.order()
        self.reordered = False

    def set_locked(self, locked):
        if self.locked == locked:
            return
        self.locked = locked
        self.setDragDropMode(self.NoDragDrop if locked else self.InternalMove)
        self.viewport().update()

    def mousePressEvent(self, event):
        row = self.indexAt(event.pos()).row()
        distance = self.viewport().width() - event.x()
        if not self.locked and event.button() == Qt.LeftButton and row >= 0 and distance < 69:
            delta = 1 if distance < 38 else -1
            if 0 <= row + delta < self.count():
                destination = row + 2 if delta > 0 else row - 1
                self.model().moveRow(self.rootIndex(), row, self.rootIndex(), destination)
                self.setCurrentRow(row + delta)
            return
        super().mousePressEvent(event)

    def dropEvent(self, event):
        if self.locked:
            event.ignore()
            return
        super().dropEvent(event)


class Window(QWidget):
    def __init__(self):
        super().__init__()
        self.setWindowTitle("东南大学 · 选课助手")
        self.setWindowIcon(app_icon())
        self.plan = None
        self.running = False
        self.saving = False
        self.last_files = None
        self.command = QProcess(self)
        self.command.setWorkingDirectory(str(ROOT))
        self.command.finished.connect(self.receive)
        self.command.errorOccurred.connect(self.process_error)
        self.setMinimumSize(456, 380)
        self.resize(474, min(616, QApplication.primaryScreen().availableGeometry().height() - 80))
        self.setStyleSheet("""
            QWidget { background: #f5f7fb; color: #19253d; font: 12px 'Microsoft YaHei UI'; }
            QLabel { background: transparent; color: #67748b; }
            QLabel#title { font-size: 20px; font-weight: bold; color: #19253d; }
            QFrame#card { background: white; border: 1px solid #e0e5ee; border-radius: 12px; }
            QListWidget { background: white; outline: none; }
            QScrollBar:vertical { width: 6px; background: white; }
            QScrollBar::handle:vertical { background: #cad2e2; min-height: 18px; border-radius: 3px; }
            QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical { height: 0; }
            QPushButton { background: transparent; color: #53627b; padding: 7px 12px; border: none; border-radius: 7px; }
            QPushButton:hover { background: #e8ecf6; }
            QPushButton:disabled { color: #9ba6ba; }
            QPushButton#save { background: #3858df; color: white; font-weight: bold; padding: 8px 16px; }
            QPushButton#save:hover { background: #2544ca; }
            QPushButton#save:disabled { background: #dfe5fa; color: #687aba; }
            QToolTip { background: white; color: #19253d; padding: 6px; border: 1px solid #dae0eb; }
        """)
        layout = QVBoxLayout(self)
        layout.setContentsMargins(16, 16, 16, 12)
        layout.setSpacing(10)
        header = QHBoxLayout()
        icon = QLabel()
        icon.setPixmap(self.windowIcon().pixmap(34, 34))
        header.addWidget(icon)
        title = QLabel("选课优先级")
        title.setObjectName("title")
        header.addWidget(title)
        header.addStretch()
        self.badge = QLabel("读取中")
        header.addWidget(self.badge)
        layout.addLayout(header)
        self.subtitle = QLabel()
        layout.addWidget(self.subtitle)
        card = QFrame()
        card.setObjectName("card")
        inside = QVBoxLayout(card)
        inside.setContentsMargins(1, 6, 1, 6)
        inside.setSpacing(2)
        columns = QHBoxLayout()
        columns.setContentsMargins(26, 0, 0, 0)
        for name, width in (("顺序", 41), ("课程名称", 0), ("主选班", 103), ("调整", 73)):
            label = QLabel(name)
            label.setFixedHeight(25)
            if width:
                label.setFixedWidth(width)
            columns.addWidget(label, 0 if width else 1)
        columns.setSpacing(0)
        self.class_title = columns.itemAt(2).widget()
        self.action_title = columns.itemAt(3).widget()
        self.action_title.setAlignment(Qt.AlignCenter)
        inside.addLayout(columns)
        self.courses = Courses()
        self.courses.model().rowsMoved.connect(self.changed)
        inside.addWidget(self.courses)
        layout.addWidget(card, 1)
        footer = QHBoxLayout()
        self.note = QLabel("正在读取当前计划…")
        footer.addWidget(self.note, 1)
        self.reset = QPushButton("撤销")
        self.reset.clicked.connect(self.undo)
        self.save = QPushButton("保存顺序")
        self.save.setObjectName("save")
        self.save.clicked.connect(self.commit)
        for button in (self.reset, self.save):
            button.setCursor(Qt.PointingHandCursor)
            button.setEnabled(False)
            footer.addWidget(button)
        layout.addLayout(footer)
        self.timer = QTimer(self)
        self.timer.timeout.connect(self.poll)
        self.timer.start(1000)
        self.refresh()

    def poll(self):
        # Avoid launching a new Node process every second while the plan is idle.
        if self.command.state() != QProcess.NotRunning:
            return
        files = (STATE / "runtime.json", STATE / "active-plan.json", ROOT / "config/recommended.json")
        try:
            stamps = tuple(path.stat().st_mtime_ns if path.exists() else None for path in files)
        except OSError:
            self.refresh()
            return
        if self.running or stamps != self.last_files:
            self.last_files = stamps
            self.refresh()

    def refresh(self):
        if self.command.state() == QProcess.NotRunning:
            self.command.start("node", ["bin/xsxk.mjs", "status", "--offline", "--json"])

    def changed(self):
        dirty = self.courses.dirty()
        self.courses.reordered = dirty
        self.save.setEnabled(dirty and not self.courses.locked)
        self.reset.setEnabled(dirty and not self.courses.locked)
        self.note.setText("顺序已更改，保存后生效" if dirty else "拖动课程或点击箭头调整顺序")
        self.courses.viewport().update()

    def undo(self):
        self.courses.load(self.plan)
        self.changed()

    def commit(self):
        if self.courses.locked or not self.courses.dirty():
            return
        if self.command.state() != QProcess.NotRunning:
            QTimer.singleShot(120, self.commit)
            return
        self.saving = True
        self.save.setEnabled(False)
        self.reset.setEnabled(False)
        self.courses.setEnabled(False)
        self.note.setText("保存中…")
        self.command.start("node", ["bin/xsxk.mjs", "reorder", self.plan["revision"],
                                    json.dumps(self.courses.order()), "--json"])

    def process_error(self, error):
        if error == QProcess.FailedToStart:
            self.timer.stop()
            self.note.setText("无法启动 Node.js，请检查安装路径")
            self.courses.set_locked(True)
            self.saving = False
            self.save.setEnabled(False)
            self.reset.setEnabled(False)

    def receive(self, code, _status):
        saving = self.saving
        self.saving = False
        self.courses.setEnabled(True)
        output = bytes(self.command.readAllStandardOutput())
        errors = bytes(self.command.readAllStandardError())
        try:
            data = json.loads(errors if code else output)
        except ValueError:
            data = {}
        if code or not data.get("ok"):
            self.last_files = None
            self.courses.set_locked(True)
            self.save.setEnabled(False)
            self.reset.setEnabled(False)
            self.note.setText("保存失败，正在重新读取计划" if saving else "读取失败，正在重试")
            self.badge.setText("暂时锁定")
            if saving:
                QTimer.singleShot(0, self.refresh)
            return
        if saving:
            self.plan = data["plan"]
            self.undo()
            self.note.setText("已保存到当前选课计划")
            self.refresh()
            return
        self.display(data)

    def display(self, data):
        process = data.get("process") or {}
        progress = process.get("progress") or {}
        plan = process.get("plan") or data.get("plan")
        running = data["running"]
        if not plan:
            self.courses.set_locked(True)
            self.save.setEnabled(False)
            self.reset.setEnabled(False)
            self.badge.setText("计划不可用")
            self.note.setText("请检查课程计划或重新导入")
            return
        changed = not self.plan or self.plan.get("revision") != plan.get("revision")
        transition = running != self.running
        if changed or transition:
            discarded = self.courses.dirty()
            self.plan = plan
            self.courses.load(plan)
            self.changed()
            if discarded:
                self.note.setText("计划已更新，已载入最新顺序")
        if self.courses.locked and not running:
            self.courses.set_locked(False)
            self.changed()
        self.running = running
        self.courses.progress = {item["id"]: item for item in progress.get("targets", [])}
        self.courses.set_locked(running)
        self.courses.viewport().update()
        self.reset.setVisible(not running)
        self.save.setVisible(not running)
        self.action_title.setText("进度" if running else "调整")
        self.class_title.setText("当前班级" if running else "主选班")
        foreground, background = ("#905809", "#ffefd2") if running else ("#097b5d", "#ddf5ec")
        self.badge.setStyleSheet(f"font-weight:bold;color:{foreground};background:{background};"
                                 "border-radius:11px;padding:4px 10px")
        self.badge.setText("选课中 · 已锁定" if running else "可编辑")
        burst = min(self.courses.burst, plan["targetCount"])
        self.subtitle.setText(f'{plan["batchName"]}    ·    共 {plan["targetCount"]} 门    ·    首批 {burst} 门')
        if running:
            phase = {"waiting": "等待开放", "preparing": "准备中", "finishing": "正在核对",
                     "finished": "已结束"}.get(progress.get("phase"), "选课中")
            self.note.setText(f'{phase}    ·    已选 {progress.get("selected", 0)} / {plan["targetCount"]} 门')
        elif transition:
            self.note.setText("选课进程已结束，优先级已解锁")

    def closeEvent(self, event):
        if self.saving:
            event.ignore()
            return
        if self.courses.dirty() and not self.running:
            choice = QMessageBox.question(self, "未保存的顺序", "放弃本次调整并关闭窗口？",
                                          QMessageBox.Yes | QMessageBox.No, QMessageBox.No)
            if choice != QMessageBox.Yes:
                event.ignore()
                return
        self.timer.stop()
        if self.command.state() != QProcess.NotRunning:
            self.command.kill()
            self.command.waitForFinished(1000)
        event.accept()


if __name__ == "__main__":
    QApplication.setAttribute(Qt.AA_EnableHighDpiScaling)
    QApplication.setAttribute(Qt.AA_UseHighDpiPixmaps)
    QApplication.setHighDpiScaleFactorRoundingPolicy(Qt.HighDpiScaleFactorRoundingPolicy.PassThrough)
    app = QApplication(sys.argv)
    window = Window()
    window.show()
    sys.exit(app.exec_())
