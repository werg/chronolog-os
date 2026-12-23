
# SPDX-License-Identifier: MIT
# Part of the cross compiler's setup hook. nixpkgs passes every configure script the options of
# Autoconf's; a hand-written one that does not know them stops. It gets only those it mentions.
chronologConfigureFlags() {
  local script="${configureScript:-./configure}" flag kept=()
  [ -f "$script" ] || return 0
  if grep -q Autoconf "$script"; then return 0; fi
  # shellcheck disable=SC2128,SC2206
  if [[ "$(declare -p configureFlags 2>/dev/null)" != "declare -a"* ]]; then
    local flags=(${configureFlags-}); unset configureFlags; declare -ga configureFlags=("${flags[@]}")
  fi
  for flag in "${configureFlags[@]}"; do
    case "$flag" in
      --enable-static | --disable-shared | --build=* | --host=*)
        local name="${flag%%=*}"; name="${name#--}"; name="${name#enable-}"; name="${name#disable-}"
        grep -qE -- "--?(enable-|disable-)?$name" "$script" || continue ;;
    esac
    kept+=("$flag")
  done
  configureFlags=("${kept[@]}")
}
preConfigureHooks+=(chronologConfigureFlags)
