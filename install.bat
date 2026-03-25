@echo off
echo Installing ClaudeReader dependencies...
echo.

py -m pip install --upgrade pip
py -m pip install -r "%~dp0requirements.txt"

echo.
if %errorlevel% equ 0 (
    echo All dependencies installed successfully.
) else (
    echo Something went wrong. Check the output above.
)
pause
