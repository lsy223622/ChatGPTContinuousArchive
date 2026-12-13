#pragma once
#include <windows.h>

inline const wchar_t* UiText(const wchar_t* zh, const wchar_t* en) {
    static const bool chinese = PRIMARYLANGID(GetUserDefaultUILanguage()) == LANG_CHINESE;
    return chinese ? zh : en;
}
