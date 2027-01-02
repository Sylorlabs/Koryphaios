#if !defined(_WIN32)
#error This synthetic probe is Windows-only.
#endif

#include <windows.h>
#include <wincrypt.h>
#include <aclapi.h>
#include <objbase.h>
#include <node_api.h>

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstring>
#include <iterator>
#include <string>
#include <vector>

namespace {

constexpr DWORD kMaxBlob = 1024u * 1024u;
constexpr char kSynthetic[] =
    "Koryphaios fixed synthetic private file witness, never a credential.";

struct ScopedHandle {
  HANDLE handle = nullptr;
  ~ScopedHandle() {
    if (handle != nullptr && handle != INVALID_HANDLE_VALUE) CloseHandle(handle);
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

bool validHandle(HANDLE value) {
  return value != nullptr && value != INVALID_HANDLE_VALUE;
}

// The legacy volume + 64-bit file index is admitted only on actual NTFS.
// ReFS and any unsupported or unreadable filesystem are explicit refusal.
bool isNtfsVolume(HANDLE handle) {
  if (!validHandle(handle)) return false;
  std::array<wchar_t, MAX_PATH + 1> name{};
  DWORD flags = 0;
  return GetVolumeInformationByHandleW(handle, nullptr, 0, nullptr, nullptr, &flags,
                                      name.data(), static_cast<DWORD>(name.size())) &&
         name[0] == L'N' && name[1] == L'T' && name[2] == L'F' &&
         name[3] == L'S' && name[4] == L'\0' &&
         (flags & FILE_PERSISTENT_ACLS) != 0;
}

struct LocalSecurityDescriptor {
  PSECURITY_DESCRIPTOR value = nullptr;
  ~LocalSecurityDescriptor() {
    if (value != nullptr) LocalFree(value);
  }
};

struct ExplicitSecurity {
  alignas(ACL) std::array<BYTE, 1024> aclBytes{};
  SECURITY_DESCRIPTOR descriptor{};
  SECURITY_ATTRIBUTES attributes{};

  bool init(UserIdentity& user, DWORD mask, DWORD flags, bool protect) {
    auto* acl = reinterpret_cast<PACL>(aclBytes.data());
    if (!InitializeAcl(acl, static_cast<DWORD>(aclBytes.size()), ACL_REVISION) ||
        !AddAccessAllowedAceEx(acl, ACL_REVISION, flags, mask, user.sid.data()) ||
        !InitializeSecurityDescriptor(&descriptor, SECURITY_DESCRIPTOR_REVISION) ||
        !SetSecurityDescriptorOwner(&descriptor, user.sid.data(), FALSE) ||
        !SetSecurityDescriptorDacl(&descriptor, TRUE, acl, FALSE) ||
        !SetSecurityDescriptorControl(&descriptor, SE_DACL_PROTECTED,
                                      protect ? SE_DACL_PROTECTED : 0)) {
      return false;
    }
    attributes.nLength = sizeof(attributes);
    attributes.lpSecurityDescriptor = &descriptor;
    attributes.bInheritHandle = FALSE;
    return true;
  }
};

enum class Check {
  Private,
  Reparse,
  WrongKind,
  WrongOwner,
  Unprotected,
  UnsupportedAcl,
  MaskMismatch,
  Unreadable
};

struct Observed {
  Check check = Check::Unreadable;
  bool actualInheritedAce = false;
  DWORD actualMask = 0;
  DWORD reparseTag = 0;
};

// Read only metadata from the supplied handle. A reparse handle is refused
// before inspecting security or reading contents. Never infer ACL from chmod.
Observed inspect(HANDLE handle, UserIdentity& user, bool directory) {
  FILE_ATTRIBUTE_TAG_INFO tag{};
  if (!isNtfsVolume(handle) ||
      !GetFileInformationByHandleEx(handle, FileAttributeTagInfo, &tag, sizeof(tag))) {
    return {};
  }
  if ((tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    return {Check::Reparse, false, 0, tag.ReparseTag};
  }
  if (((tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) != directory ||
      GetFileType(handle) != FILE_TYPE_DISK) {
    return {Check::WrongKind, false};
  }

  LocalSecurityDescriptor sd;
  PSID owner = nullptr;
  PACL acl = nullptr;
  if (GetSecurityInfo(handle, SE_FILE_OBJECT,
                      OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                      &owner, nullptr, &acl, nullptr, &sd.value) != ERROR_SUCCESS ||
      sd.value == nullptr || owner == nullptr || !IsValidSid(owner)) {
    return {};
  }
  if (!EqualSid(owner, user.sid.data())) return {Check::WrongOwner, false};
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  DWORD revision = 0;
  BOOL present = FALSE;
  BOOL defaulted = FALSE;
  PACL actual = nullptr;
  if (!GetSecurityDescriptorControl(sd.value, &control, &revision) ||
      !GetSecurityDescriptorDacl(sd.value, &present, &actual, &defaulted)) {
    return {};
  }
  if (!present || acl == nullptr || actual != acl || !IsValidAcl(acl)) {
    return {Check::UnsupportedAcl, false};
  }
  bool inherited = false;
  bool exact = !defaulted && acl->AceCount == 1;
  DWORD observedMask = 0;
  const BYTE expectedFlags = directory ? OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE : 0;
  for (DWORD i = 0; i < acl->AceCount; ++i) {
    void* item = nullptr;
    if (!GetAce(acl, i, &item) || item == nullptr) return {};
    const auto* header = static_cast<const ACE_HEADER*>(item);
    inherited = inherited || (header->AceFlags & INHERITED_ACE) != 0;
    constexpr size_t sidOffset = offsetof(ACCESS_ALLOWED_ACE, SidStart);
    constexpr size_t sidHeader = offsetof(SID, SubAuthority);
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || header->AceFlags != expectedFlags ||
        header->AceSize < sidOffset + sidHeader) {
      exact = false;
      continue;
    }
    const auto* ace = static_cast<const ACCESS_ALLOWED_ACE*>(item);
    const auto* sidShape = reinterpret_cast<const SID*>(&ace->SidStart);
    auto* sid = const_cast<DWORD*>(&ace->SidStart);
    const DWORD available = static_cast<DWORD>(header->AceSize - sidOffset);
    if (sidShape->SubAuthorityCount > SID_MAX_SUB_AUTHORITIES ||
        GetSidLengthRequired(sidShape->SubAuthorityCount) > available ||
        !IsValidSid(sid) || !EqualSid(sid, user.sid.data())) {
      exact = false;
      continue;
    }
    observedMask = ace->Mask;
  }
  if ((control & SE_DACL_PROTECTED) == 0 || inherited) {
    return {Check::Unprotected, inherited};
  }
  if (!exact) return {Check::UnsupportedAcl, inherited};
  if (observedMask != FILE_ALL_ACCESS) {
    return {Check::MaskMismatch, inherited, observedMask};
  }
  return {Check::Private, inherited, observedMask};
}

bool sameObject(HANDLE left, HANDLE right) {
  BY_HANDLE_FILE_INFORMATION a{};
  BY_HANDLE_FILE_INFORMATION b{};
  return isNtfsVolume(left) && isNtfsVolume(right) &&
         GetFileInformationByHandle(left, &a) && GetFileInformationByHandle(right, &b) &&
         (a.nFileIndexHigh != 0 || a.nFileIndexLow != 0) &&
         (b.nFileIndexHigh != 0 || b.nFileIndexLow != 0) &&
         a.dwVolumeSerialNumber == b.dwVolumeSerialNumber &&
         a.nFileIndexHigh == b.nFileIndexHigh && a.nFileIndexLow == b.nFileIndexLow;
}

struct FileIdentity {
  DWORD volume = 0;
  DWORD high = 0;
  DWORD low = 0;
  bool known = false;

  bool capture(HANDLE handle) {
    BY_HANDLE_FILE_INFORMATION info{};
    if (!isNtfsVolume(handle) || !GetFileInformationByHandle(handle, &info) ||
        info.nNumberOfLinks != 1) {
      return false;
    }
    volume = info.dwVolumeSerialNumber;
    high = info.nFileIndexHigh;
    low = info.nFileIndexLow;
    known = high != 0 || low != 0;
    return known;
  }
  bool matches(HANDLE handle) const {
    FileIdentity actual;
    return known && actual.capture(handle) && volume == actual.volume &&
           high == actual.high && low == actual.low;
  }
};

HANDLE openMetadata(const std::wstring& path, bool directory) {
  return CreateFileW(path.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES,
                     FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                     nullptr, OPEN_EXISTING,
                     FILE_FLAG_OPEN_REPARSE_POINT |
                         (directory ? FILE_FLAG_BACKUP_SEMANTICS : 0),
                     nullptr);
}

bool localTempParent(ScopedHandle& parent, std::wstring& path) {
  std::array<wchar_t, MAX_PATH + 1> temp{};
  const DWORD count = GetTempPathW(static_cast<DWORD>(temp.size()), temp.data());
  if (count == 0 || count >= temp.size()) return false;
  std::wstring input(temp.data(), count);
  while (input.size() > 3 && input.back() == L'\\') input.pop_back();
  parent.handle = openMetadata(input, true);
  FILE_ATTRIBUTE_TAG_INFO tag{};
  if (!isNtfsVolume(parent.handle) ||
      !GetFileInformationByHandleEx(parent.handle, FileAttributeTagInfo, &tag, sizeof(tag)) ||
      (tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
      (tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 ||
      GetFileType(parent.handle) != FILE_TYPE_DISK) {
    return false;
  }
  std::array<wchar_t, 32768> canonical{};
  const DWORD length = GetFinalPathNameByHandleW(
      parent.handle, canonical.data(), static_cast<DWORD>(canonical.size()),
      FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (length < 8 || length >= canonical.size()) return false;
  path.assign(canonical.data(), length);
  // Restrict this hosted fixture to an actual local DOS volume. No UNC,
  // relative path, caller-supplied root, or alternate device namespace.
  if (path.compare(0, 4, L"\\\\?\\") != 0 ||
      !((path[4] >= L'A' && path[4] <= L'Z') ||
        (path[4] >= L'a' && path[4] <= L'z')) ||
      path[5] != L':' || path[6] != L'\\' ||
      GetDriveTypeW(path.substr(4, 3).c_str()) != DRIVE_FIXED) {
    return false;
  }
  // Refuse ordinary temp roots entirely. The reviewed workflow creates a
  // fresh dedicated fixture parent with a fixed prefix and 32 hex digits.
  constexpr wchar_t prefix[] = L"kory-private-record-fixture-";
  const auto last = path.find_last_of(L'\\');
  if (last == std::wstring::npos) return false;
  const std::wstring leaf = path.substr(last + 1);
  if (leaf.size() != std::size(prefix) - 1 + 32 ||
      leaf.compare(0, std::size(prefix) - 1, prefix) != 0) {
    return false;
  }
  for (size_t i = std::size(prefix) - 1; i < leaf.size(); ++i) {
    const wchar_t ch = leaf[i];
    if (!((ch >= L'0' && ch <= L'9') || (ch >= L'a' && ch <= L'f'))) return false;
  }
  return true;
}

// Owned, exclusively-created names only. No recursive deletion or change to
// an existing object's security descriptor. On uncertainty leave the test
// red; the outer workflow refuses a nonempty fixture directory.
struct Fixture {
  std::wstring root;
  std::wstring record;
  std::wstring inherited;
  std::wstring restricted;
  std::wstring link;
  bool ownRoot = false;
  bool ownRecord = false;
  bool ownInherited = false;
  bool ownRestricted = false;
  bool ownLink = false;
  ScopedHandle directory;
  FileIdentity recordId;
  FileIdentity inheritedId;
  FileIdentity restrictedId;
  FileIdentity linkId;

  bool rootStillOwned(UserIdentity& user) {
    if (!ownRoot || !validHandle(directory.handle)) return false;
    ScopedHandle actual;
    actual.handle = openMetadata(root, true);
    return sameObject(directory.handle, actual.handle) &&
           inspect(actual.handle, user, true).check == Check::Private;
  }

  bool removeFile(const std::wstring& path, bool& owned, const FileIdentity& identity) {
    if (!owned) return true;
    {
      ScopedHandle actual;
      actual.handle = openMetadata(path, false);
      if (!identity.matches(actual.handle)) return false;
    }
    if (!DeleteFileW(path.c_str())) return false;
    owned = false;
    return true;
  }

  bool cleanup(UserIdentity& user) {
    if (!ownRoot) return true;
    if (!rootStillOwned(user)) return false;
    bool ok = true;
    if (!removeFile(link, ownLink, linkId)) ok = false;
    if (!removeFile(restricted, ownRestricted, restrictedId)) ok = false;
    if (!removeFile(inherited, ownInherited, inheritedId)) ok = false;
    if (!removeFile(record, ownRecord, recordId)) ok = false;
    if (!CloseHandle(directory.handle)) return false;
    directory.handle = nullptr;
    if (!ok || !RemoveDirectoryW(root.c_str())) return false;
    ownRoot = false;
    const DWORD attributes = GetFileAttributesW(root.c_str());
    return attributes == INVALID_FILE_ATTRIBUTES &&
           (GetLastError() == ERROR_FILE_NOT_FOUND || GetLastError() == ERROR_PATH_NOT_FOUND);
  }
};

bool createFixture(ScopedHandle& parent, Fixture& fixture, UserIdentity& user) {
  std::wstring base;
  if (!localTempParent(parent, base)) return false;
  ScopedHandle actualParent;
  actualParent.handle = openMetadata(base, true);
  if (!sameObject(parent.handle, actualParent.handle)) return false;
  GUID id{};
  wchar_t name[40]{};
  if (CoCreateGuid(&id) != S_OK || StringFromGUID2(id, name, 40) == 0) return false;
  fixture.root = base + (base.back() == L'\\' ? L"" : L"\\") + L"kory-fixed-private-" + name;
  fixture.record = fixture.root + L"\\record.bin";
  fixture.inherited = fixture.root + L"\\inherited.bin";
  fixture.restricted = fixture.root + L"\\restricted.bin";
  fixture.link = fixture.root + L"\\record-link.bin";
  ExplicitSecurity security;
  if (!security.init(user, FILE_ALL_ACCESS, OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE, true) ||
      !CreateDirectoryW(fixture.root.c_str(), &security.attributes)) {
    return false;
  }
  fixture.ownRoot = true;
  fixture.directory.handle = openMetadata(fixture.root, true);
  return fixture.rootStillOwned(user);
}

HANDLE createOwnedFile(Fixture& fixture, UserIdentity& user, const std::wstring& path,
                       bool& owned, FileIdentity& identity,
                       ExplicitSecurity& security, DWORD access) {
  if (!fixture.rootStillOwned(user)) return INVALID_HANDLE_VALUE;
  HANDLE handle = CreateFileW(path.c_str(), access, FILE_SHARE_READ,
                              &security.attributes, CREATE_NEW,
                              FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (validHandle(handle)) {
    owned = true;
    if (!identity.capture(handle)) {
      CloseHandle(handle);
      return INVALID_HANDLE_VALUE;
    }
  }
  return handle;
}

bool fileRoundTrip(Fixture& fixture, UserIdentity& user) {
  ExplicitSecurity security;
  if (!security.init(user, FILE_ALL_ACCESS, 0, true)) return false;
  ScopedHandle file;
  file.handle = createOwnedFile(fixture, user, fixture.record, fixture.ownRecord,
                                fixture.recordId, security, GENERIC_READ | GENERIC_WRITE | READ_CONTROL);
  if (inspect(file.handle, user, false).check != Check::Private) return false;

  // Only a fixed nonsecret literal, never a caller payload or real credential.
  struct Witness {
    BYTE bytes[sizeof(kSynthetic)]{};
    ~Witness() { SecureZeroMemory(bytes, sizeof(bytes)); }
  } payload;
  std::memcpy(payload.bytes, kSynthetic, sizeof(payload.bytes));
  constexpr DWORD length = static_cast<DWORD>(sizeof(payload.bytes) - 1);
  DATA_BLOB input{length, payload.bytes};
  ScopedBlob sealed;
  if (!CryptProtectData(&input, nullptr, nullptr, nullptr, nullptr,
                        CRYPTPROTECT_UI_FORBIDDEN, &sealed.blob) ||
      sealed.blob.pbData == nullptr || sealed.blob.cbData <= length ||
      sealed.blob.cbData > kMaxBlob) {
    return false;
  }
  DWORD written = 0;
  if (!WriteFile(file.handle, sealed.blob.pbData, sealed.blob.cbData, &written, nullptr) ||
      written != sealed.blob.cbData || !FlushFileBuffers(file.handle)) {
    return false;
  }
  if (!fixture.recordId.matches(file.handle) ||
      inspect(file.handle, user, false).check != Check::Private ||
      !CloseHandle(file.handle)) {
    return false;
  }
  file.handle = nullptr;
  if (!fixture.rootStillOwned(user)) return false;
  // Recover the stored bytes through a new handle to the same actual private
  // file, not from the in-memory protected buffer or a followed reparse path.
  file.handle = CreateFileW(fixture.record.c_str(), GENERIC_READ | READ_CONTROL,
                            FILE_SHARE_READ, nullptr, OPEN_EXISTING,
                            FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  LARGE_INTEGER size{};
  if (!fixture.recordId.matches(file.handle) ||
      inspect(file.handle, user, false).check != Check::Private ||
      !GetFileSizeEx(file.handle, &size) ||
      size.QuadPart != sealed.blob.cbData) {
    return false;
  }
  WipedBytes stored;
  stored.bytes.resize(sealed.blob.cbData);
  DWORD got = 0;
  if (!ReadFile(file.handle, stored.bytes.data(), static_cast<DWORD>(stored.bytes.size()),
                 &got, nullptr) ||
      got != stored.bytes.size() ||
      std::memcmp(stored.bytes.data(), sealed.blob.pbData, got) != 0 ||
      std::search(stored.bytes.begin(), stored.bytes.end(), input.pbData,
                  input.pbData + length) != stored.bytes.end() ||
      inspect(file.handle, user, false).check != Check::Private) {
    return false;
  }
  DATA_BLOB disk{got, stored.bytes.data()};
  ScopedBlob opened;
  return CryptUnprotectData(&disk, nullptr, nullptr, nullptr, nullptr,
                            CRYPTPROTECT_UI_FORBIDDEN, &opened.blob) &&
         opened.blob.pbData != nullptr && opened.blob.cbData == length &&
         std::memcmp(opened.blob.pbData, input.pbData, length) == 0;
}

bool refuseInherited(Fixture& fixture, UserIdentity& user) {
  // An unprotected, same-user-only descriptor in our private directory.
  // Its explicit mask differs from the parent's inheritable full mask;
  // actual inherited ACE observation is mandatory, not a simulated flag.
  ExplicitSecurity security;
  if (!security.init(user, READ_CONTROL | FILE_READ_ATTRIBUTES | DELETE, 0, false)) return false;
  ScopedHandle file;
  file.handle = createOwnedFile(fixture, user, fixture.inherited, fixture.ownInherited,
                                fixture.inheritedId, security, READ_CONTROL | FILE_READ_ATTRIBUTES);
  const Observed result = inspect(file.handle, user, false);
  return result.check == Check::Unprotected && result.actualInheritedAce;
}

bool refuseRestricted(Fixture& fixture, UserIdentity& user) {
  // A protected actual file with a deliberately insufficient same-user mask.
  // No broad principal or permissive DACL is ever added.
  ExplicitSecurity security;
  if (!security.init(user, READ_CONTROL | FILE_READ_ATTRIBUTES | DELETE, 0, true)) return false;
  ScopedHandle file;
  file.handle = createOwnedFile(fixture, user, fixture.restricted, fixture.ownRestricted,
                                fixture.restrictedId, security, READ_CONTROL | FILE_READ_ATTRIBUTES);
  const Observed result = inspect(file.handle, user, false);
  return result.check == Check::MaskMismatch && !result.actualInheritedAce &&
         result.actualMask == (READ_CONTROL | FILE_READ_ATTRIBUTES | DELETE);
}

bool refuseReparse(Fixture& fixture, UserIdentity& user) {
  if (!fixture.rootStillOwned(user)) return false;
  // Actual symlink to our exact own harmless file, never outside this root.
  // If the runner disallows it, fail; do not enable privilege or skip.
  if (!CreateSymbolicLinkW(fixture.link.c_str(), L"record.bin",
                          SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE)) {
    return false;
  }
  fixture.ownLink = true;
  ScopedHandle link;
  link.handle = openMetadata(fixture.link, false);
  if (!fixture.linkId.capture(link.handle)) return false;
  const Observed result = inspect(link.handle, user, false);
  return result.check == Check::Reparse && result.reparseTag == IO_REPARSE_TAG_SYMLINK;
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

napi_value runPrivateRecordProbe(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 0) {
    return fail(env, "ERR_SYNTHETIC_INPUT", "Fixed private-file witness accepts no arguments");
  }

  UserIdentity user;
  if (!currentUserIdentity(user)) {
    return fail(env, "ERR_SYNTHETIC_IDENTITY", "Current-user identity could not be established");
  }
  ScopedHandle parent;
  Fixture fixture;
  const char* failure = "ERR_SYNTHETIC_ROOT";
  try {
    if (createFixture(parent, fixture, user)) {
      failure = "ERR_SYNTHETIC_RECORD";
      if (fileRoundTrip(fixture, user)) {
        failure = "ERR_SYNTHETIC_INHERITED";
        if (refuseInherited(fixture, user)) {
          failure = "ERR_SYNTHETIC_RESTRICTED";
          if (refuseRestricted(fixture, user)) {
            failure = "ERR_SYNTHETIC_REPARSE";
            if (refuseReparse(fixture, user)) failure = nullptr;
          }
        }
      }
    }
  } catch (...) {
    failure = "ERR_SYNTHETIC_INTERNAL";
  }
  bool cleaned = false;
  try {
    cleaned = fixture.cleanup(user);
  } catch (...) {
    cleaned = false;
  }
  if (!cleaned) {
    return fail(env, "ERR_SYNTHETIC_CLEANUP", "Owned private-file fixture cleanup failed");
  }
  if (failure != nullptr) {
    return fail(env, failure, "Fixed private-file checks failed");
  }
  UserIdentity after;
  if (!currentUserIdentity(after) || user.length != after.length ||
      !EqualSid(user.sid.data(), after.sid.data())) {
    return fail(env, "ERR_SYNTHETIC_IDENTITY", "Current-user identity changed during the fixture");
  }

  napi_value result;
  if (napi_create_object(env, &result) != napi_ok ||
      !setTrue(env, result, "currentUserBound") ||
      !setTrue(env, result, "protectedDirectoryAndFile") ||
      !setTrue(env, result, "ciphertextFileRoundTrip") ||
      !setTrue(env, result, "inheritedAclDenied") ||
      !setTrue(env, result, "restrictedAclDenied") ||
      !setTrue(env, result, "reparseDenied") ||
      !setTrue(env, result, "ownedFixtureCleaned")) {
    return fail(env, "ERR_SYNTHETIC_RESULT", "Fixed private-file result creation failed");
  }
  return result;
}

}  // namespace

NAPI_MODULE_INIT() {
  napi_value function;
  if (napi_create_function(env, "runPrivateRecordProbe", NAPI_AUTO_LENGTH,
                           runPrivateRecordProbe, nullptr, &function) != napi_ok ||
      napi_set_named_property(env, exports, "runPrivateRecordProbe", function) != napi_ok) {
    return fail(env, "ERR_SYNTHETIC_INIT", "Fixed private-file fixture initialization failed");
  }
  return exports;
}
