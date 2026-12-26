# NOTICE

Alma Purge is a clean-room implementation for the Alma plugin API. Its
feature architecture (a customisable prompt layer with Apply / Revert /
Save / Cleanup actions, per-model prompt swapping, multiple rule sets,
commands and model tools) was inspired by **dsh-purge**:

- Original author: 小杨 ([@YuJunZhiXue](https://github.com/YuJunZhiXue))
- Maintained since 1.6.0 by [@HimLeoing](https://github.com/HimLeoing)
- Source: https://github.com/HimLeoing/dsh-purge (MIT)

No dsh-purge source code, patch table, or bundled prompt text is included
in this plugin. Alma Purge does not patch any host application, does not
auto-grant approvals, and does not alter sandbox or filesystem policy.
