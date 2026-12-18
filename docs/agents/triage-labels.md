# トリアージラベル

スキルが使う分類名と、このプロジェクトで記録する状態名を対応させる。

| 分類名 | 状態名 | 意味 |
| --- | --- | --- |
| needs-triage | needs-triage | 管理者による内容確認と対応方針の判断が必要 |
| needs-info | needs-info | 報告者からの追加情報を待っている |
| ready-for-agent | ready-for-agent | 仕様が十分に決まり、エージェントが実装できる |
| ready-for-human | ready-for-human | 人による実装が必要 |
| wontfix | wontfix | 対応しない |

スキルが分類の適用を指示した場合は、対応する状態名を使う。
ローカル Markdown の課題では `Status: needs-triage` のように記録する。
