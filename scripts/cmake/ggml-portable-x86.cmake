# Force portable x86_64 SIMD for whisper.cpp / ggml builds (no -march=native, no AVX-512).
# Passed via CMAKE_PROJECT_INCLUDE_BEFORE because whisper-rs-sys 0.13.1 forwards CMAKE_*
# env vars to CMake but ignores GGML_* env vars.
if(CMAKE_SYSTEM_PROCESSOR MATCHES "^(x86_64|AMD64|amd64|x64|i686)$"
   OR CMAKE_GENERATOR_PLATFORM MATCHES "^(x64|Win32)$")
  set(GGML_NATIVE OFF CACHE BOOL "Disable host-specific instructions for portable binaries" FORCE)
  set(GGML_AVX ON CACHE BOOL "Enable AVX" FORCE)
  set(GGML_AVX2 ON CACHE BOOL "Enable AVX2" FORCE)
  set(GGML_AVX512 OFF CACHE BOOL "Disable AVX-512F" FORCE)
  set(GGML_AVX512_VBMI OFF CACHE BOOL "Disable AVX-512 VBMI" FORCE)
  set(GGML_AVX512_VNNI OFF CACHE BOOL "Disable AVX-512 VNNI" FORCE)
  set(GGML_AVX512_BF16 OFF CACHE BOOL "Disable AVX-512 BF16" FORCE)
  if(NOT MSVC)
    set(GGML_FMA ON CACHE BOOL "Enable FMA" FORCE)
    set(GGML_F16C ON CACHE BOOL "Enable F16C" FORCE)
  endif()
endif()
