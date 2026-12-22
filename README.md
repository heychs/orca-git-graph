# Remote Git Graph (Orca 플러그인)

포커스된 워크스페이스 저장소의 Git 그래프를 오른쪽 사이드바에 보여 주고, 우클릭으로 Git 작업을 실행합니다.
`orca serve`로 띄운 원격 서버의 워크스페이스도 지원합니다.

버전별 변경 사항은 [CHANGELOG.md](CHANGELOG.md)에 있습니다.

## 동작 방식

Orca 플러그인 worker는 항상 **desktop 쪽에서** 실행됩니다. 그래서 워크스페이스가 다른 호스트에 있으면
(`runtime:…` 또는 `ssh:…`) desktop에서 `ssh <호스트> sh -c '…git…'`로 서버의 저장소를 읽고 씁니다.
로컬 워크스페이스는 desktop에서 `git`을 바로 실행합니다.

- 그래프 한 번 불러올 때 SSH 왕복은 1번입니다 (명령 여러 개를 한 스크립트로 묶어 보냄).
- 기본적으로 SSH 연결을 3분간 재사용합니다 (ControlMaster). Windows에서는 쓰지 않습니다.
- 서버에서 git 명령은 `GIT_TERMINAL_PROMPT=0`로 실행되므로, fetch/push에 필요한 인증은 **서버 쪽**
  설정(SSH 키, credential helper)으로 되어 있어야 합니다.

## 설치

**카탈로그로 설치 (권장: Update 버튼과 자동 업데이트가 됨)**
1. Orca → **Settings → Plugins → ⋯ → Catalog sources…**에서 Git URL `https://github.com/heychs/orca-git-graph`, ref `main`으로 카탈로그를 추가합니다.
2. 플러그인 목록에서 **Remote Git Graph**를 설치하고 권한을 승인합니다. 요청 권한: `workspace:read`, `workspace:write`(파일·diff 열기), `settings:own`, 전체 접근(worker).
3. 이후 업데이트: 목록의 ⋯ → **Check for update**, 또는 **Update plugins automatically**(기본 켜짐)로 새 릴리스가 등록되고 12시간 뒤 자동 설치됩니다. 새 권한이 필요한 업데이트는 **Update needs review**로 표시되고 승인을 기다립니다.

Git URL이나 개발 폴더로 이미 설치했다면 먼저 지우고 카탈로그에서 다시 설치하세요. Orca는 플러그인을 설치한 출처에서만 업데이트합니다.

**SSH 설정**
- **Settings → Plugins → Remote Git Graph**에서 **SSH host**를 설정합니다.
  - desktop 터미널에서 `ssh <값> true`가 비밀번호 없이 통과해야 합니다 (키 또는 ssh-agent).
  - 서버가 여러 대면 **SSH host per Orca host**에 `runtime:env_xxx = my-server`처럼 한 줄씩 씁니다.
    host id는 SSH가 설정되지 않은 상태에서 패널을 열면 화면에 표시됩니다.
- 오른쪽 사이드바의 브랜치 아이콘(**Git Graph**)을 엽니다. 넓게 보려면 사이드바 폭을 늘리세요.

## 릴리스 (관리자용)

1. `orca-plugin.json`의 `version`을 올리고 커밋합니다.
2. `node tools/catalog-release.mjs --changelog "변경 내용"`을 실행합니다. 방금 커밋을 고정하고, Orca가 설치할 때 계산하는 것과 같은 파일 해시를 계산해 `orca-catalog.json` 맨 앞에 릴리스를 추가합니다.
3. `orca-catalog.json`을 커밋하고 push합니다.

## 기능

**가독성**
- 체크아웃된 브랜치의 first-parent 줄기를 항상 맨 왼쪽 직선 레인에 고정
- 브랜치 이름 기준으로 레인 색 고정 (새로고침해도 같은 브랜치는 같은 색, main/master는 파란색)
- `main ⇄ origin`: 로컬과 원격이 같은 커밋이면 배지 하나로 합침
- 추적 브랜치가 있는 모든 로컬 브랜치에 ↑ahead ↓behind 표시
- 원격 브랜치: 구름 아이콘 + 점선 테두리. 로컬 브랜치가 추적 중인 원격(`origin/main` 등)은 그 로컬 브랜치와 같은 색으로 진하게 표시
- 로컬에 없는 원격 브랜치(추적하는 로컬 브랜치도, 같은 이름의 로컬 브랜치도 없음)는 회색 배지로, 그 브랜치에만 있는 커밋의 레인은 옅은 회색 얇은 점선으로 표시 (기본값). 보기 옵션의 **Gray out remote-only branches**를 끄면 다른 브랜치처럼 색으로 표시
- 태그는 태그 아이콘, HEAD 커밋은 강조 노드, 머지 커밋은 속 빈 노드
- 커밋되지 않은 변경은 맨 위 점선 노드로 표시
- stash는 만든 커밋에서 갈라져 나온 네모 노드와 `stash@{n}` 배지로 표시
- 폭에 따라 작성자/SHA/날짜 열을 자동으로 숨김, 검색 시 일치하지 않는 행은 흐리게 (Enter/Shift+Enter로 이동)
- **Uncommitted changes** 행을 클릭하면 바뀐 파일을 Source Control처럼 묶어서 표시 (충돌 / Staged / Staged 후 다시 수정 / Changes / Untracked). 파일을 클릭하면 HEAD 대비 diff가 탭으로 열림
- 커밋 클릭 시 하단 상세 패널: 메시지 본문, 부모(클릭 이동), 포함 브랜치, 변경 파일과 +/−
- 변경 파일을 클릭하면 **그 커밋의 diff가 에디터 탭으로** 열림 (Unified/Split, 전체 파일 보기, 줄바꿈)
  - 줄 안에서 실제로 바뀐 글자만 강조 (글자 단위 diff, 비슷한 줄끼리 짝지어 비교)
  - 오른쪽 개요 막대에 삭제(왼쪽, 빨강)·추가(오른쪽, 초록) 위치 표시, 클릭·드래그로 이동
  - 우클릭 메뉴: Open diff / Open current version(현재 작업 트리 버전) / Copy path
  - diff는 워크스페이스의 `.orca/remote-git-graph-diffs/`에 작은 스냅샷 파일(`.gitgraphdiff`)로 저장되어 열립니다. Orca 플러그인 API에 과거 diff를 직접 여는 기능이 없어서, 원격 서버에서도 동작하는 유일한 방법입니다.
  - 이 폴더는 저장소의 `info/exclude`에 등록되어 `git status`에 나오지 않고, 최근 40개만 남깁니다. 스냅샷에는 diff 내용이 들어 있으니 민감한 저장소라면 참고하세요.

**우클릭 Git 작업** (실행 전 확인 창에 실제 실행할 `git` 명령을 그대로 보여 줌)
- 커밋: detached checkout, 브랜치/태그 생성, 현재 브랜치로 merge, rebase, cherry-pick, revert, reset(soft/mixed/hard), SHA·제목 복사
- 로컬 브랜치: checkout(더블클릭도 가능), merge, rebase, pull(ff-only/merge/rebase), push(-u, force-with-lease), 이름 변경, 삭제, 원격 브랜치 삭제
  - **Fast-forward to origin/…**, **Reset to origin/…**: 체크아웃하지 않고 추적 브랜치에 맞춤. 다른 워크트리에 체크아웃된 브랜치는 그 워크트리에서 실행(폴더 아이콘으로 표시). 그 워크트리에 커밋 안 한 변경이 있으면 Reset은 "Discard uncommitted changes"를 체크해야만 실행
  - 다른 워크트리에 체크아웃된 브랜치는 Checkout이 비활성화되고, Delete 대신 **Delete branch and its worktree…**가 나옴: 워크트리 폴더(`git worktree remove`)와 브랜치를 함께 삭제. 잃게 될 것(커밋 안 한 변경, 이 브랜치에만 있는 커밋, `.env` 같은 무시된 파일)을 미리 보여 주고, 확인 창 뒤에 최종 경고를 한 번 더 띄움. 메인 워크트리와 지금 워크트리는 삭제 불가
- 원격 브랜치: 로컬 추적 브랜치로 checkout, merge, rebase, 원격에서 삭제, 이 원격을 추적하는 로컬 브랜치를 여기로 fast-forward / reset
- 태그: checkout, merge, push, 로컬/원격 삭제
- 커밋되지 않은 변경: stash, stash pop
- stash: apply, apply --index, pop, stash에서 브랜치 만들기, drop
- merge/rebase/cherry-pick/revert 진행 중이면 상단 배너에서 Continue/Abort

**기타**
- 보기 옵션 → **Selected branches…**: 고른 브랜치만 그래프에 표시 (저장소마다 따로 기억). 두 개를 고르면 서로에게 없는 커밋 수를 표시 (예: main ↔ staging)
- 보기 옵션 → **Text size** 또는 Ctrl/Cmd `+` `-` `0`: 글씨·행 높이·그래프를 함께 확대/축소 (85%~140%)
- 툴바: Pull(↓ 받을 커밋 수), Push(↑ 보낼 커밋 수), Fetch(구름 아이콘, 마지막 fetch 시각·실패 표시), 새로고침, 보기 옵션
  - Pull은 fast-forward로 받고, 갈라진 경우 merge/rebase를 고르는 창을 엽니다
  - Push는 추적 중인 브랜치로 보내고, upstream이 없으면 upstream 설정 창을 엽니다
- 자동 새로고침과 자동 fetch는 worker가 백그라운드에서 처리해서, 패널이 가려져 있거나 Orca 창이 포커스를 잃어도 동작합니다 (확인 10초, fetch 5분마다, 패널이 열려 있는 동안만)
- 300개씩 불러오고 아래에서 더 불러오기

## 설정

| 설정 | 설명 |
| --- | --- |
| SSH host | 원격 워크스페이스용 SSH 대상 (`~/.ssh/config` 별칭 또는 `user@host`) |
| SSH host per Orca host | `hostId = 대상` 줄 목록, SSH host보다 우선 |
| ssh program | ssh 실행 파일 경로. 비우면 Windows는 `C:\Windows\System32\OpenSSH\ssh.exe`, 그 외는 PATH의 ssh |
| Extra ssh options | 예: `-p 2222 -i ~/.ssh/work_key` |
| Reuse SSH connections | ControlMaster 재사용 (기본 켬) |
| Commits per page | 한 번에 불러올 커밋 수 (기본 300) |
| Auto-refresh interval | 변경 확인 주기(초), 0이면 끔 |
| Auto-fetch interval | 백그라운드 fetch 주기(분), 0이면 끔 |

## 문제 해결

**진단 리포트**: 보기 옵션 메뉴(≡) → **Diagnostics…**, 또는 오류 화면·실패 창의 **Run diagnostics** 버튼.
아래 항목을 차례로 점검하고 결과를 텍스트로 보여 줍니다. **Copy**로 복사하거나 **Save…**로 파일로 저장할 수 있습니다.
1. desktop 환경: 플러그인/호스트 API 버전, OS, `SSH_AUTH_SOCK` 유무
2. 플러그인 설정값과 해석된 host 매핑
3. 포커스된 워크스페이스 조회: `readContext`, `workspace.list` 매칭 결과, host id 분포
4. 최종 대상: 로컬인지 SSH인지, 어느 경로인지
5. SSH: `ssh -V`, 실제 접속 후 원격 사용자·셸·git 위치·버전, 경로 존재 여부, `git rev-parse`
6. 그래프 로드에 쓰는 git 명령 12개 각각의 종료 코드와 stderr
7. 최근 활동 기록: 요청, git 실행(어디서, 몇 ms, 실패 시 stderr), 예외, 그리고 패널 쪽 오류

**Recent activity log…**는 점검을 다시 돌리지 않고 최근 기록만 보여 줍니다.
리포트에는 호스트 이름과 경로가 들어가지만, 키나 비밀번호는 들어가지 않습니다.

- 같은 기록이 Orca 플러그인 로그에도 한 줄씩 남습니다: `orca plugin logs local.remote-git-graph`
- "Could not connect over SSH": desktop 터미널에서 `ssh -o BatchMode=yes <host> git --version`이 되는지 확인
- 서버의 workspace 경로가 SSH 사용자로 접근 가능한지 확인 (Orca serve를 실행한 사용자와 같은 계정 권장)
