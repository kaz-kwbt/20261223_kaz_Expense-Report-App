# Changelog

All notable changes to this project will be documented in this file.

## [v0.1.0] - 2026-12-23
### Added
- 初期プロジェクト構成・バージョン管理基盤（`VERSION`, `CHANGELOG.md`, `.gitignore`, `pyproject.toml`, `start.bat`）
- 仕訳帳（`记账_日元` シート）の完全読み取り専用パーサーとメモリ内日付昇順ソート
- 0円行・月末精算/戻し行・取消/返金ペア候補の自動検出
- ローカルルール＋学習辞書（`data/rules.default.json` / `data/rules.json`）による内容・支払先・備考・証憑種別の自動推定と学習保存
- OneDrive スクショフォルダ読込＆ブラウザのドラッグ＆ドロップ両対応の証憑管理＋ブラウザ内トリミング機能
- Sheet1↔Sheet2 突合（漏れ・重複・未入力・金額確認）の自動チェックエンジン
- 既存フォーマットを維持し、セル枠に収めた画像添付と `SUM` 動的拡張に対応した `yyyymmdd_<作成者>_経費精算書.xlsx` 出力エンジン
- 作成者（デフォルト: 川端）とシート内申請者（デフォルト: 冯熙）を分離した 5 ステップ・ウィザード Web UI
