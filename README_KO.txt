온라인 폭탄 돌리기 (Firebase 미사용)

구성 파일
- server.js : 실시간 방/게임 서버
- public/index.html : 휴대폰용 게임 화면
- package.json : 서버 패키지 설정

중요
HTML 파일만 휴대폰에 열면 온라인 방 기능은 연결되지 않습니다.
서버를 인터넷에 배포한 뒤, 배포된 주소로 친구들이 접속해야 합니다.

배포 방법 (Render 무료 테스트)
1. GitHub 계정에서 새 저장소(repository)를 만듭니다.
2. 이 폴더의 파일 3개와 public 폴더를 저장소에 올립니다.
3. https://render.com 에 로그인하고 New > Web Service를 선택합니다.
4. GitHub 저장소를 연결합니다.
5. Build Command: npm install
6. Start Command: npm start
7. Free 플랜을 선택하고 Deploy를 누릅니다.
8. 배포된 https://...onrender.com 주소를 친구들에게 공유합니다.

Render 무료 서비스는 사용하지 않으면 잠들 수 있어, 다시 접속할 때 잠시 기다릴 수 있습니다.
온라인 플레이에는 배포 과정이 필요합니다. Firebase 설정은 필요하지 않습니다.
