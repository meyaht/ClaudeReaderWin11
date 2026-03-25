@echo off
cd /d C:\_Projects\ClaudeReader

echo Starting ClaudeReader...

REM Launch push-to-talk daemon in its own window (stays open, shows transcription log)
REM cmd /k keeps the window open even if ptt.py crashes, so you can read the error
start "PTT" cmd /k python ptt.py

REM Small delay so PTT window appears first
timeout /t 2 /nobreak >nul

REM Launch Streamlit UI (opens browser automatically)
start "ClaudeReader UI" /D "C:\_Projects\ClaudeReader" streamlit run app.py --server.port 8052 --server.headless false

exit
