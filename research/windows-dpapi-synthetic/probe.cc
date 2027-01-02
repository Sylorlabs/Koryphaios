#if !defined(_WIN32)
#error This synthetic probe is Windows-only.
#endif

#include <windows.h>
#include <wincrypt.h>
#include <node_api.h>

#include <algorithm>
#include <array>
#include <cstring>
#include <vector>

namespace {

constexpr DWORD kMaxBlob = 1024u * 1024u;
constexpr char kScope[] = "current-user";
constexpr char kSynthetic[] =
    "Koryphaios fixed synthetic DPAPI round-trip witness, never a credential.";

struct ScopedHandle {
  HANDLE handle = nullptr;
  ~ScopedHandle() {
    if (handle != nullptr) CloseHandle(handle);
  }
  ScopedHandle() = default;
  ScopedHandle(const ScopedHandle&) = delete;
  ScopedHandle& operator=(const ScopedHandle&) = delete;
};

struct ScopedBlob {
  DATA_BLOB blob{};
  ~ScopedBlob() {
    if (blob.pbData != nullptr) {
      if (blob.cbData != 0) SecureZeroMemory(blob.pbData, blob.cbData);
      LocalFree(blob.pbData);
    }
  }
  ScopedBlob() = default;
  ScopedBlob(const ScopedBlob&) = delete;
  ScopedBlob& operator=(const ScopedBlob&) = delete;
};

struct WipedBytes {
  std::vector<BYTE> bytes;
  ~WipedBytes() {
    if (!bytes.empty()) SecureZeroMemory(bytes.data(), bytes.size());
  }
};

struct UserIdentity {
  alignas(DWORD) std::array<BYTE, SECURITY_MAX_SID_SIZE> sid{};
  DWORD length = 0;
  ~UserIdentity() { SecureZeroMemory(sid.data(), sid.size()); }
};

// Query only our own process user identity. Refuse any impersonating thread
// or ambiguous token state instead of changing credentials or privileges.
bool currentUserIdentity(UserIdentity& result) {
  HANDLE threadToken = nullptr;
  if (OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, TRUE, &threadToken)) {
    ScopedHandle thread;
    thread.handle = threadToken;
    return false;
  }
  if (GetLastError() != ERROR_NO_TOKEN) return false;

  HANDLE processToken = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &processToken)) return false;
  ScopedHandle process;
  process.handle = processToken;
  struct TokenUserBuffer {
    alignas(TOKEN_USER) BYTE bytes[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE + 64]{};
    ~TokenUserBuffer() { SecureZeroMemory(bytes, sizeof(bytes)); }
  } buffer;
  DWORD used = 0;
  if (!GetTokenInformation(process.handle, TokenUser, buffer.bytes,
                           static_cast<DWORD>(sizeof(buffer.bytes)), &used)) {
    return false;
  }
  if (used < sizeof(TOKEN_USER) || used > sizeof(buffer.bytes)) return false;
  const auto* user = reinterpret_cast<const TOKEN_USER*>(buffer.bytes);
  if (user->User.Sid == nullptr || !IsValidSid(user->User.Sid)) return false;
  const DWORD length = GetLengthSid(user->User.Sid);
  if (length == 0 || length > result.sid.size()) return false;
  if (!CopySid(static_cast<DWORD>(result.sid.size()), result.sid.data(),
               user->User.Sid)) {
    return false;
  }
  result.length = length;
  return true;
}

bool matchesSynthetic(const DATA_BLOB& blob, const BYTE* bytes, DWORD length) {
  return blob.pbData != nullptr && blob.cbData == length &&
         std::memcmp(blob.pbData, bytes, length) == 0;
}

napi_value fail(napi_env env, const char* code, const char* message) {
  napi_throw_error(env, code, message);
  return nullptr;
}

bool setTrue(napi_env env, napi_value object, const char* key) {
  napi_value value;
  return napi_get_boolean(env, true, &value) == napi_ok &&
         napi_set_named_property(env, object, key, value) == napi_ok;
}

// This sole exported diagnostic accepts a scope selector, NOT secret bytes,
// paths, user identities, or arbitrary operations. All data is fixed below.
napi_value runSyntheticProbe(napi_env env, napi_callback_info info) {
  try {
    size_t argc = 2;
    napi_value argv[2];
    napi_valuetype type;
    size_t size = 0;
    char scope[sizeof(kScope)]{};
    size_t written = 0;
    if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
        argc != 1 || napi_typeof(env, argv[0], &type) != napi_ok ||
        type != napi_string ||
        napi_get_value_string_utf8(env, argv[0], nullptr, 0, &size) != napi_ok ||
        size != sizeof(kScope) - 1 ||
        napi_get_value_string_utf8(env, argv[0], scope, sizeof(scope), &written) != napi_ok ||
        written != size || std::memcmp(scope, kScope, size) != 0) {
      return fail(env, "ERR_SYNTHETIC_SCOPE", "Only current-user synthetic scope is supported");
    }

    UserIdentity before;
    if (!currentUserIdentity(before)) {
      return fail(env, "ERR_SYNTHETIC_IDENTITY", "Current-user identity could not be established");
    }

    // Fixed harmless local witness only. Never accept or retrieve credentials.
    struct Witness {
      BYTE bytes[sizeof(kSynthetic)]{};
      ~Witness() { SecureZeroMemory(bytes, sizeof(bytes)); }
    } payload;
    std::memcpy(payload.bytes, kSynthetic, sizeof(payload.bytes));
    constexpr DWORD length = static_cast<DWORD>(sizeof(payload.bytes) - 1);
    DATA_BLOB input{length, payload.bytes};
    ScopedBlob sealed;
    // User-scoped, no UI and deliberately no machine-wide flag.
    if (!CryptProtectData(&input, nullptr, nullptr, nullptr, nullptr,
                          CRYPTPROTECT_UI_FORBIDDEN, &sealed.blob)) {
      return fail(env, "ERR_SYNTHETIC_PROTECT", "Synthetic user protection failed");
    }
    if (sealed.blob.pbData == nullptr || sealed.blob.cbData <= length ||
        sealed.blob.cbData > kMaxBlob) {
      return fail(env, "ERR_SYNTHETIC_PROTECT", "Invalid protected synthetic result");
    }
    const BYTE* sealedStart = sealed.blob.pbData;
    const BYTE* sealedEnd = sealedStart + sealed.blob.cbData;
    const BYTE* plain = input.pbData;
    if (std::search(sealedStart, sealedEnd,
                    plain, plain + length) != sealedEnd) {
      return fail(env, "ERR_SYNTHETIC_PLAINTEXT", "Protected witness contains its plaintext");
    }

    ScopedBlob opened;
    if (!CryptUnprotectData(&sealed.blob, nullptr, nullptr, nullptr, nullptr,
                            CRYPTPROTECT_UI_FORBIDDEN, &opened.blob) ||
        !matchesSynthetic(opened.blob, plain, length)) {
      return fail(env, "ERR_SYNTHETIC_ROUNDTRIP", "Synthetic same-user round trip failed");
    }

    // Mutate only this newly-created synthetic protected blob. Never accept
    // altered output as the expected value, even if the OS reports success.
    WipedBytes altered;
    altered.bytes.assign(sealedStart, sealedEnd);
    altered.bytes[altered.bytes.size() / 2] ^= 0x80;
    DATA_BLOB alteredInput{static_cast<DWORD>(altered.bytes.size()), altered.bytes.data()};
    ScopedBlob alteredOutput;
    const BOOL openedAltered = CryptUnprotectData(
        &alteredInput, nullptr, nullptr, nullptr, nullptr,
        CRYPTPROTECT_UI_FORBIDDEN, &alteredOutput.blob);
    if (openedAltered && matchesSynthetic(alteredOutput.blob, plain, length)) {
      return fail(env, "ERR_SYNTHETIC_TAMPER", "Altered witness unexpectedly recovered the original");
    }

    UserIdentity after;
    if (!currentUserIdentity(after) || before.length != after.length ||
        !EqualSid(before.sid.data(), after.sid.data())) {
      return fail(env, "ERR_SYNTHETIC_IDENTITY", "Current-user identity changed during the probe");
    }

    // Return only bounded booleans; no SID, protected bytes, or plaintext.
    napi_value result;
    if (napi_create_object(env, &result) != napi_ok ||
        !setTrue(env, result, "currentUserBound") ||
        !setTrue(env, result, "sameUserRoundTrip") ||
        !setTrue(env, result, "ciphertextNotPlaintext") ||
        !setTrue(env, result, "alteredWitnessDenied")) {
      return fail(env, "ERR_SYNTHETIC_RESULT", "Synthetic result creation failed");
    }
    return result;
  } catch (...) {
    return fail(env, "ERR_SYNTHETIC_INTERNAL", "Synthetic native probe failed");
  }
}

}  // namespace

NAPI_MODULE_INIT() {
  napi_value function;
  if (napi_create_function(env, "runSyntheticProbe", NAPI_AUTO_LENGTH,
                           runSyntheticProbe, nullptr, &function) != napi_ok ||
      napi_set_named_property(env, exports, "runSyntheticProbe", function) != napi_ok) {
    return fail(env, "ERR_SYNTHETIC_INIT", "Synthetic native probe initialization failed");
  }
  return exports;
}
