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
#include <cstdio>
#include <cstring>
#include <iterator>
#include <string>
#include <vector>

namespace {

constexpr DWORD kMaxBlob = 1024u * 1024u;
// Only our fixed empty protected insufficient-control file gets this mask.
// The same user may observe metadata, synchronize a synchronous handle and
// delete the owned fixture, but receives no file data or ACL-write rights.
constexpr DWORD kNegativeFixtureMask = READ_CONTROL | FILE_READ_ATTRIBUTES | DELETE | SYNCHRONIZE;
static_assert((kNegativeFixtureMask & (FILE_READ_DATA | FILE_WRITE_DATA | FILE_APPEND_DATA |
                                      FILE_EXECUTE | WRITE_DAC | WRITE_OWNER)) == 0);
static_assert(kNegativeFixtureMask != FILE_ALL_ACCESS);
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

// Bounded failure vocabulary only. No SID, path, payload, native error text,
// ACL bits or user information is ever printed by this diagnostic.
enum class PolicyReason { NotObserved, NtfsUnverified, AttributesUnavailable, Reparse, KindMismatch, SecurityInfoUnavailable, OwnerMismatch, DescriptorUnavailable, DaclInvalid, DaclDefaulted, AceCountMismatch, AceUnavailable, AceShapeMismatch, AceSidMismatch, Unprotected, InheritedAce, InheritedFixtureMismatch, MaskMismatch, Private };
const char* enumName(PolicyReason value) {
  switch (value) {
    case PolicyReason::NotObserved: return "NotObserved";
    case PolicyReason::NtfsUnverified: return "NtfsUnverified";
    case PolicyReason::AttributesUnavailable: return "AttributesUnavailable";
    case PolicyReason::Reparse: return "Reparse";
    case PolicyReason::KindMismatch: return "KindMismatch";
    case PolicyReason::SecurityInfoUnavailable: return "SecurityInfoUnavailable";
    case PolicyReason::OwnerMismatch: return "OwnerMismatch";
    case PolicyReason::DescriptorUnavailable: return "DescriptorUnavailable";
    case PolicyReason::DaclInvalid: return "DaclInvalid";
    case PolicyReason::DaclDefaulted: return "DaclDefaulted";
    case PolicyReason::AceCountMismatch: return "AceCountMismatch";
    case PolicyReason::AceUnavailable: return "AceUnavailable";
    case PolicyReason::AceShapeMismatch: return "AceShapeMismatch";
    case PolicyReason::AceSidMismatch: return "AceSidMismatch";
    case PolicyReason::Unprotected: return "Unprotected";
    case PolicyReason::InheritedAce: return "InheritedAce";
    case PolicyReason::InheritedFixtureMismatch: return "InheritedFixtureMismatch";
    case PolicyReason::MaskMismatch: return "MaskMismatch";
    case PolicyReason::Private: return "Private";
  }
  return "Unknown";
}

enum class IdentityReason { NotObserved, NtfsUnverified, FileInfoUnavailable, ZeroIndex, ObjectMismatch, Match };
const char* enumName(IdentityReason value) {
  switch (value) {
    case IdentityReason::NotObserved: return "NotObserved";
    case IdentityReason::NtfsUnverified: return "NtfsUnverified";
    case IdentityReason::FileInfoUnavailable: return "FileInfoUnavailable";
    case IdentityReason::ZeroIndex: return "ZeroIndex";
    case IdentityReason::ObjectMismatch: return "ObjectMismatch";
    case IdentityReason::Match: return "Match";
  }
  return "Unknown";
}

enum class RootReason { NotObserved, NotOwned, DirectoryHandleMissing, MetadataOpenFailed, IdentityRefused, PolicyRefused, Verified };
const char* enumName(RootReason value) {
  switch (value) {
    case RootReason::NotObserved: return "NotObserved";
    case RootReason::NotOwned: return "NotOwned";
    case RootReason::DirectoryHandleMissing: return "DirectoryHandleMissing";
    case RootReason::MetadataOpenFailed: return "MetadataOpenFailed";
    case RootReason::IdentityRefused: return "IdentityRefused";
    case RootReason::PolicyRefused: return "PolicyRefused";
    case RootReason::Verified: return "Verified";
  }
  return "Unknown";
}

enum class RemovalReason { NotAttempted, NotOwned, MetadataOpenRefused, ExpectedIdentityUnknown, IdentityObservationRefused, IdentityMismatch, DeleteRefused, Removed };
const char* enumName(RemovalReason value) {
  switch (value) {
    case RemovalReason::NotAttempted: return "NotAttempted";
    case RemovalReason::NotOwned: return "NotOwned";
    case RemovalReason::MetadataOpenRefused: return "MetadataOpenRefused";
    case RemovalReason::ExpectedIdentityUnknown: return "ExpectedIdentityUnknown";
    case RemovalReason::IdentityObservationRefused: return "IdentityObservationRefused";
    case RemovalReason::IdentityMismatch: return "IdentityMismatch";
    case RemovalReason::DeleteRefused: return "DeleteRefused";
    case RemovalReason::Removed: return "Removed";
  }
  return "Unknown";
}

enum class CleanupReason { NotAttempted, NoRoot, RootRefused, ChildRefused, DirectoryCloseRefused, DirectoryRemoveRefused, AbsenceUnverified, Complete, Internal };
const char* enumName(CleanupReason value) {
  switch (value) {
    case CleanupReason::NotAttempted: return "NotAttempted";
    case CleanupReason::NoRoot: return "NoRoot";
    case CleanupReason::RootRefused: return "RootRefused";
    case CleanupReason::ChildRefused: return "ChildRefused";
    case CleanupReason::DirectoryCloseRefused: return "DirectoryCloseRefused";
    case CleanupReason::DirectoryRemoveRefused: return "DirectoryRemoveRefused";
    case CleanupReason::AbsenceUnverified: return "AbsenceUnverified";
    case CleanupReason::Complete: return "Complete";
    case CleanupReason::Internal: return "Internal";
  }
  return "Unknown";
}

enum class ProbeStep { NotStarted, TempParent, ParentIdentity, UniqueName, RootDescriptor, RootCreate, RootVerify, RecordDescriptor, RecordInitialPolicy, RecordProtect, RecordWrite, RecordClose, RecordReopen, RecordRead, RecordRoundTrip, InheritedParent, InheritedCreate, InheritedIdentity, InheritedPolicy, InheritedEmpty, RestrictedDescriptor, RestrictedPolicy, ReparseRoot, ReparseCreate, ReparseIdentity, ReparsePolicy, Complete, Internal };
const char* enumName(ProbeStep value) {
  switch (value) {
    case ProbeStep::NotStarted: return "NotStarted";
    case ProbeStep::TempParent: return "TempParent";
    case ProbeStep::ParentIdentity: return "ParentIdentity";
    case ProbeStep::UniqueName: return "UniqueName";
    case ProbeStep::RootDescriptor: return "RootDescriptor";
    case ProbeStep::RootCreate: return "RootCreate";
    case ProbeStep::RootVerify: return "RootVerify";
    case ProbeStep::RecordDescriptor: return "RecordDescriptor";
    case ProbeStep::RecordInitialPolicy: return "RecordInitialPolicy";
    case ProbeStep::RecordProtect: return "RecordProtect";
    case ProbeStep::RecordWrite: return "RecordWrite";
    case ProbeStep::RecordClose: return "RecordClose";
    case ProbeStep::RecordReopen: return "RecordReopen";
    case ProbeStep::RecordRead: return "RecordRead";
    case ProbeStep::RecordRoundTrip: return "RecordRoundTrip";
    case ProbeStep::InheritedParent: return "InheritedParent";
    case ProbeStep::InheritedCreate: return "InheritedCreate";
    case ProbeStep::InheritedIdentity: return "InheritedIdentity";
    case ProbeStep::InheritedPolicy: return "InheritedPolicy";
    case ProbeStep::InheritedEmpty: return "InheritedEmpty";
    case ProbeStep::RestrictedDescriptor: return "RestrictedDescriptor";
    case ProbeStep::RestrictedPolicy: return "RestrictedPolicy";
    case ProbeStep::ReparseRoot: return "ReparseRoot";
    case ProbeStep::ReparseCreate: return "ReparseCreate";
    case ProbeStep::ReparseIdentity: return "ReparseIdentity";
    case ProbeStep::ReparsePolicy: return "ReparsePolicy";
    case ProbeStep::Complete: return "Complete";
    case ProbeStep::Internal: return "Internal";
  }
  return "Unknown";
}

struct Observed {
  Check check = Check::Unreadable;
  bool actualInheritedAce = false;
  DWORD actualMask = 0;
  DWORD reparseTag = 0;
  bool actualInheritedFixtureAcl = false;
};

// Narrow readback of an ACE in the actual fixed synthetic child's validated
// non-null ACL, never a supplied or fabricated INHERITED_ACE flag.
bool matchesCurrentUserFixtureAce(const ACE_HEADER* header, UserIdentity& user,
                                 BYTE flags, DWORD mask) {
  constexpr size_t sidOffset = offsetof(ACCESS_ALLOWED_ACE, SidStart);
  constexpr size_t sidHeader = offsetof(SID, SubAuthority);
  if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || header->AceFlags != flags ||
      header->AceSize < sidOffset + sidHeader) return false;
  const auto* ace = reinterpret_cast<const ACCESS_ALLOWED_ACE*>(header);
  const auto* sidShape = reinterpret_cast<const SID*>(&ace->SidStart);
  auto* sid = const_cast<DWORD*>(&ace->SidStart);
  const DWORD available = static_cast<DWORD>(header->AceSize - sidOffset);
  return sidShape->SubAuthorityCount <= SID_MAX_SUB_AUTHORITIES &&
         GetSidLengthRequired(sidShape->SubAuthorityCount) <= available &&
         IsValidSid(sid) && EqualSid(sid, user.sid.data()) && ace->Mask == mask;
}

// Read only metadata from the supplied handle. A reparse handle is refused
// before inspecting security or reading contents. Never infer ACL from chmod.
Observed inspect(HANDLE handle, UserIdentity& user, bool directory,
                 PolicyReason* why = nullptr, bool verifyInheritedFixture = false) {
  const auto note = [&](PolicyReason reason) { if (why) *why = reason; };
  note(PolicyReason::NotObserved);
  FILE_ATTRIBUTE_TAG_INFO tag{};
  if (!isNtfsVolume(handle)) {
    note(PolicyReason::NtfsUnverified);
    return {};
  }
  if (!GetFileInformationByHandleEx(handle, FileAttributeTagInfo, &tag, sizeof(tag))) {
    note(PolicyReason::AttributesUnavailable);
    return {};
  }
  if ((tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    note(PolicyReason::Reparse);
    return {Check::Reparse, false, 0, tag.ReparseTag};
  }
  if (((tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) != directory ||
      GetFileType(handle) != FILE_TYPE_DISK) {
    note(PolicyReason::KindMismatch);
    return {Check::WrongKind, false};
  }

  LocalSecurityDescriptor sd;
  PSID owner = nullptr;
  PACL acl = nullptr;
  if (GetSecurityInfo(handle, SE_FILE_OBJECT,
                      OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                      &owner, nullptr, &acl, nullptr, &sd.value) != ERROR_SUCCESS ||
      sd.value == nullptr || owner == nullptr || !IsValidSid(owner)) {
    note(PolicyReason::SecurityInfoUnavailable);
    return {};
  }
  if (!EqualSid(owner, user.sid.data())) {
    note(PolicyReason::OwnerMismatch);
    return {Check::WrongOwner, false};
  }
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  DWORD revision = 0;
  BOOL present = FALSE;
  BOOL defaulted = FALSE;
  PACL actual = nullptr;
  if (!GetSecurityDescriptorControl(sd.value, &control, &revision) ||
      !GetSecurityDescriptorDacl(sd.value, &present, &actual, &defaulted)) {
    note(PolicyReason::DescriptorUnavailable);
    return {};
  }
  if (!present || acl == nullptr || actual != acl || !IsValidAcl(acl)) {
    note(PolicyReason::DaclInvalid);
    return {Check::UnsupportedAcl, false};
  }
  bool inherited = false;
  bool exact = !defaulted && acl->AceCount == 1;
  // The inherited-only EMPTY child has no explicit child descriptor. Require
  // exactly the actual effective inherited ACE from the verified same-user
  // parent. No token-default, explicit, extra, or differently scoped ACE.
  bool exactInheritedFixture = verifyInheritedFixture && !directory && !defaulted &&
      (control & SE_DACL_PROTECTED) == 0 && acl->AceCount == 1;
  DWORD fixtureInherited = 0;
  PolicyReason exactReason = defaulted ? PolicyReason::DaclDefaulted :
      (acl->AceCount != 1 ? PolicyReason::AceCountMismatch : PolicyReason::Private);
  DWORD observedMask = 0;
  const BYTE expectedFlags = directory ? OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE : 0;
  for (DWORD i = 0; i < acl->AceCount; ++i) {
    void* item = nullptr;
    if (!GetAce(acl, i, &item) || item == nullptr) {
      note(PolicyReason::AceUnavailable);
      return {};
    }
    const auto* header = static_cast<const ACE_HEADER*>(item);
    inherited = inherited || (header->AceFlags & INHERITED_ACE) != 0;
    if (exactInheritedFixture) {
      if (matchesCurrentUserFixtureAce(header, user, INHERITED_ACE, FILE_ALL_ACCESS)) {
        ++fixtureInherited;
      } else {
        exactInheritedFixture = false;
      }
    }
    constexpr size_t sidOffset = offsetof(ACCESS_ALLOWED_ACE, SidStart);
    constexpr size_t sidHeader = offsetof(SID, SubAuthority);
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || header->AceFlags != expectedFlags ||
        header->AceSize < sidOffset + sidHeader) {
      exact = false;
      if (exactReason == PolicyReason::Private) exactReason = PolicyReason::AceShapeMismatch;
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
      if (exactReason == PolicyReason::Private) exactReason = PolicyReason::AceSidMismatch;
      continue;
    }
    observedMask = ace->Mask;
  }
  if ((control & SE_DACL_PROTECTED) == 0 || inherited) {
    const bool exactFixture = exactInheritedFixture && fixtureInherited == 1;
    note(inherited ? (verifyInheritedFixture && !exactFixture ?
                      PolicyReason::InheritedFixtureMismatch : PolicyReason::InheritedAce) :
                      PolicyReason::Unprotected);
    return {Check::Unprotected, inherited, 0, 0, exactFixture};
  }
  if (!exact) {
    note(exactReason);
    return {Check::UnsupportedAcl, inherited};
  }
  if (observedMask != FILE_ALL_ACCESS) {
    note(PolicyReason::MaskMismatch);
    return {Check::MaskMismatch, inherited, observedMask};
  }
  note(PolicyReason::Private);
  return {Check::Private, inherited, observedMask};
}

bool sameObject(HANDLE left, HANDLE right, IdentityReason* why = nullptr) {
  const auto note = [&](IdentityReason reason) { if (why) *why = reason; };
  BY_HANDLE_FILE_INFORMATION a{};
  BY_HANDLE_FILE_INFORMATION b{};
  if (!isNtfsVolume(left) || !isNtfsVolume(right)) {
    note(IdentityReason::NtfsUnverified);
    return false;
  }
  if (!GetFileInformationByHandle(left, &a) || !GetFileInformationByHandle(right, &b)) {
    note(IdentityReason::FileInfoUnavailable);
    return false;
  }
  if ((a.nFileIndexHigh == 0 && a.nFileIndexLow == 0) ||
      (b.nFileIndexHigh == 0 && b.nFileIndexLow == 0)) {
    note(IdentityReason::ZeroIndex);
    return false;
  }
  if (a.dwVolumeSerialNumber != b.dwVolumeSerialNumber ||
      a.nFileIndexHigh != b.nFileIndexHigh || a.nFileIndexLow != b.nFileIndexLow) {
    note(IdentityReason::ObjectMismatch);
    return false;
  }
  note(IdentityReason::Match);
  return true;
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
  ProbeStep step = ProbeStep::NotStarted;
  RootReason rootReason = RootReason::NotObserved;
  IdentityReason rootIdentity = IdentityReason::NotObserved;
  PolicyReason rootPolicy = PolicyReason::NotObserved;
  PolicyReason objectPolicy = PolicyReason::NotObserved;
  CleanupReason cleanupReason = CleanupReason::NotAttempted;
  RemovalReason linkRemoval = RemovalReason::NotAttempted;
  RemovalReason restrictedRemoval = RemovalReason::NotAttempted;
  RemovalReason inheritedRemoval = RemovalReason::NotAttempted;
  RemovalReason recordRemoval = RemovalReason::NotAttempted;

  bool rootStillOwned(UserIdentity& user) {
    rootIdentity = IdentityReason::NotObserved;
    rootPolicy = PolicyReason::NotObserved;
    if (!ownRoot) {
      rootReason = RootReason::NotOwned;
      return false;
    }
    if (!validHandle(directory.handle)) {
      rootReason = RootReason::DirectoryHandleMissing;
      return false;
    }
    ScopedHandle actual;
    actual.handle = openMetadata(root, true);
    if (!validHandle(actual.handle)) {
      rootReason = RootReason::MetadataOpenFailed;
      return false;
    }
    if (!sameObject(directory.handle, actual.handle, &rootIdentity)) {
      rootReason = RootReason::IdentityRefused;
      return false;
    }
    if (inspect(actual.handle, user, true, &rootPolicy).check != Check::Private) {
      rootReason = RootReason::PolicyRefused;
      return false;
    }
    rootReason = RootReason::Verified;
    return true;
  }

  bool removeFile(const std::wstring& path, bool& owned, const FileIdentity& identity,
                  RemovalReason& why) {
    if (!owned) {
      why = RemovalReason::NotOwned;
      return true;
    }
    {
      ScopedHandle actual;
      actual.handle = openMetadata(path, false);
      if (!validHandle(actual.handle)) {
        why = RemovalReason::MetadataOpenRefused;
        return false;
      }
      if (!identity.known) {
        why = RemovalReason::ExpectedIdentityUnknown;
        return false;
      }
      FileIdentity observed;
      if (!observed.capture(actual.handle)) {
        why = RemovalReason::IdentityObservationRefused;
        return false;
      }
      if (identity.volume != observed.volume || identity.high != observed.high ||
          identity.low != observed.low) {
        why = RemovalReason::IdentityMismatch;
        return false;
      }
    }
    if (!DeleteFileW(path.c_str())) {
      why = RemovalReason::DeleteRefused;
      return false;
    }
    owned = false;
    why = RemovalReason::Removed;
    return true;
  }

  bool cleanup(UserIdentity& user) {
    if (!ownRoot) {
      cleanupReason = CleanupReason::NoRoot;
      rootReason = RootReason::NotObserved;
      rootIdentity = IdentityReason::NotObserved;
      rootPolicy = PolicyReason::NotObserved;
      return true;
    }
    if (!rootStillOwned(user)) {
      cleanupReason = CleanupReason::RootRefused;
      return false;
    }
    bool ok = true;
    if (!removeFile(link, ownLink, linkId, linkRemoval)) ok = false;
    if (!removeFile(restricted, ownRestricted, restrictedId, restrictedRemoval)) ok = false;
    if (!removeFile(inherited, ownInherited, inheritedId, inheritedRemoval)) ok = false;
    if (!removeFile(record, ownRecord, recordId, recordRemoval)) ok = false;
    if (!CloseHandle(directory.handle)) {
      cleanupReason = CleanupReason::DirectoryCloseRefused;
      return false;
    }
    directory.handle = nullptr;
    if (!ok) {
      cleanupReason = CleanupReason::ChildRefused;
      return false;
    }
    if (!RemoveDirectoryW(root.c_str())) {
      cleanupReason = CleanupReason::DirectoryRemoveRefused;
      return false;
    }
    ownRoot = false;
    const DWORD attributes = GetFileAttributesW(root.c_str());
    const bool absent = attributes == INVALID_FILE_ATTRIBUTES &&
           (GetLastError() == ERROR_FILE_NOT_FOUND || GetLastError() == ERROR_PATH_NOT_FOUND);
    cleanupReason = absent ? CleanupReason::Complete : CleanupReason::AbsenceUnverified;
    return absent;
  }
};

bool createFixture(ScopedHandle& parent, Fixture& fixture, UserIdentity& user) {
  std::wstring base;
  fixture.step = ProbeStep::TempParent;
  if (!localTempParent(parent, base)) return false;
  fixture.step = ProbeStep::ParentIdentity;
  ScopedHandle actualParent;
  actualParent.handle = openMetadata(base, true);
  if (!sameObject(parent.handle, actualParent.handle, &fixture.rootIdentity)) return false;
  fixture.step = ProbeStep::UniqueName;
  GUID id{};
  wchar_t name[40]{};
  if (CoCreateGuid(&id) != S_OK || StringFromGUID2(id, name, 40) == 0) return false;
  fixture.root = base + (base.back() == L'\\' ? L"" : L"\\") + L"kory-fixed-private-" + name;
  fixture.record = fixture.root + L"\\record.bin";
  fixture.inherited = fixture.root + L"\\inherited.bin";
  fixture.restricted = fixture.root + L"\\restricted.bin";
  fixture.link = fixture.root + L"\\record-link.bin";
  ExplicitSecurity security;
  fixture.step = ProbeStep::RootDescriptor;
  if (!security.init(user, FILE_ALL_ACCESS, OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE, true)) {
    return false;
  }
  fixture.step = ProbeStep::RootCreate;
  if (!CreateDirectoryW(fixture.root.c_str(), &security.attributes)) return false;
  fixture.ownRoot = true;
  fixture.step = ProbeStep::RootVerify;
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
  fixture.step = ProbeStep::RecordDescriptor;
  ExplicitSecurity security;
  if (!security.init(user, FILE_ALL_ACCESS, 0, true)) return false;
  fixture.step = ProbeStep::RecordInitialPolicy;
  fixture.objectPolicy = PolicyReason::NotObserved;
  ScopedHandle file;
  file.handle = createOwnedFile(fixture, user, fixture.record, fixture.ownRecord,
                                fixture.recordId, security, GENERIC_READ | GENERIC_WRITE | READ_CONTROL);
  if (inspect(file.handle, user, false, &fixture.objectPolicy).check != Check::Private) return false;

  fixture.step = ProbeStep::RecordProtect;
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
  fixture.step = ProbeStep::RecordWrite;
  DWORD written = 0;
  if (!WriteFile(file.handle, sealed.blob.pbData, sealed.blob.cbData, &written, nullptr) ||
      written != sealed.blob.cbData || !FlushFileBuffers(file.handle)) {
    return false;
  }
  fixture.step = ProbeStep::RecordClose;
  fixture.objectPolicy = PolicyReason::NotObserved;
  if (!fixture.recordId.matches(file.handle) ||
      inspect(file.handle, user, false, &fixture.objectPolicy).check != Check::Private ||
      !CloseHandle(file.handle)) {
    return false;
  }
  file.handle = nullptr;
  fixture.step = ProbeStep::RecordReopen;
  fixture.objectPolicy = PolicyReason::NotObserved;
  if (!fixture.rootStillOwned(user)) return false;
  // Recover the stored bytes through a new handle to the same actual private
  // file, not from the in-memory protected buffer or a followed reparse path.
  file.handle = CreateFileW(fixture.record.c_str(), GENERIC_READ | READ_CONTROL,
                            FILE_SHARE_READ, nullptr, OPEN_EXISTING,
                            FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  LARGE_INTEGER size{};
  if (!fixture.recordId.matches(file.handle) ||
      inspect(file.handle, user, false, &fixture.objectPolicy).check != Check::Private ||
      !GetFileSizeEx(file.handle, &size) ||
      size.QuadPart != sealed.blob.cbData) {
    return false;
  }
  fixture.step = ProbeStep::RecordRead;
  fixture.objectPolicy = PolicyReason::NotObserved;
  WipedBytes stored;
  stored.bytes.resize(sealed.blob.cbData);
  DWORD got = 0;
  if (!ReadFile(file.handle, stored.bytes.data(), static_cast<DWORD>(stored.bytes.size()),
                 &got, nullptr) ||
      got != stored.bytes.size() ||
      std::memcmp(stored.bytes.data(), sealed.blob.pbData, got) != 0 ||
      std::search(stored.bytes.begin(), stored.bytes.end(), input.pbData,
                  input.pbData + length) != stored.bytes.end() ||
      inspect(file.handle, user, false, &fixture.objectPolicy).check != Check::Private) {
    return false;
  }
  fixture.step = ProbeStep::RecordRoundTrip;
  DATA_BLOB disk{got, stored.bytes.data()};
  ScopedBlob opened;
  return CryptUnprotectData(&disk, nullptr, nullptr, nullptr, nullptr,
                            CRYPTPROTECT_UI_FORBIDDEN, &opened.blob) &&
         opened.blob.pbData != nullptr && opened.blob.cbData == length &&
         std::memcmp(opened.blob.pbData, input.pbData, length) == 0;
}

bool refuseInherited(Fixture& fixture, UserIdentity& user) {
  fixture.step = ProbeStep::InheritedParent;
  fixture.objectPolicy = PolicyReason::NotObserved;
  if (!fixture.rootStillOwned(user)) return false;
  // This one fixed disposable EMPTY child intentionally exercises the native
  // new-file inheritance path rather than specifying an explicit child DACL.
  // No SECURITY_ATTRIBUTES is not an explicit null DACL. The parent has just
  // passed its exact current-user protected inheritable-ACE check. This is
  // never a storage/default fallback, and the child's ACL is not presumed
  // private. No payload or data access is requested, even on refusal.
  fixture.step = ProbeStep::InheritedCreate;
  ScopedHandle file;
  file.handle = CreateFileW(fixture.inherited.c_str(),
                            READ_CONTROL | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                            FILE_SHARE_READ, nullptr, CREATE_NEW,
                            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (!validHandle(file.handle)) return false;
  fixture.ownInherited = true;
  fixture.step = ProbeStep::InheritedIdentity;
  if (!fixture.inheritedId.capture(file.handle)) return false;
  fixture.step = ProbeStep::InheritedPolicy;
  const Observed result = inspect(file.handle, user, false, &fixture.objectPolicy, true);
  if (result.check != Check::Unprotected || !result.actualInheritedAce ||
      !result.actualInheritedFixtureAcl) return false;
  fixture.step = ProbeStep::InheritedEmpty;
  LARGE_INTEGER size{};
  return GetFileSizeEx(file.handle, &size) && size.QuadPart == 0 &&
         fixture.inheritedId.matches(file.handle) && fixture.rootStillOwned(user);
}

bool refuseRestricted(Fixture& fixture, UserIdentity& user) {
  fixture.step = ProbeStep::RestrictedDescriptor;
  fixture.objectPolicy = PolicyReason::NotObserved;
  // A protected actual file with a deliberately insufficient same-user mask.
  // No broad principal or permissive DACL is ever added.
  ExplicitSecurity security;
  if (!security.init(user, kNegativeFixtureMask, 0, true)) return false;
  fixture.step = ProbeStep::RestrictedPolicy;
  ScopedHandle file;
  file.handle = createOwnedFile(fixture, user, fixture.restricted, fixture.ownRestricted,
                                fixture.restrictedId, security,
                                READ_CONTROL | FILE_READ_ATTRIBUTES | SYNCHRONIZE);
  const Observed result = inspect(file.handle, user, false, &fixture.objectPolicy);
  return result.check == Check::MaskMismatch && !result.actualInheritedAce &&
         result.actualMask == kNegativeFixtureMask;
}

bool refuseReparse(Fixture& fixture, UserIdentity& user) {
  fixture.step = ProbeStep::ReparseRoot;
  fixture.objectPolicy = PolicyReason::NotObserved;
  if (!fixture.rootStillOwned(user)) return false;
  fixture.step = ProbeStep::ReparseCreate;
  // Actual symlink to our exact own harmless file, never outside this root.
  // If the runner disallows it, fail; do not enable privilege or skip.
  if (!CreateSymbolicLinkW(fixture.link.c_str(), L"record.bin",
                          SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE)) {
    return false;
  }
  fixture.ownLink = true;
  fixture.step = ProbeStep::ReparseIdentity;
  ScopedHandle link;
  link.handle = openMetadata(fixture.link, false);
  if (!fixture.linkId.capture(link.handle)) return false;
  fixture.step = ProbeStep::ReparsePolicy;
  const Observed result = inspect(link.handle, user, false, &fixture.objectPolicy);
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
            if (refuseReparse(fixture, user)) {
              failure = nullptr;
              fixture.step = ProbeStep::Complete;
            }
          }
        }
      }
    }
  } catch (...) {
    failure = "ERR_SYNTHETIC_INTERNAL";
    fixture.step = ProbeStep::Internal;
  }
  // Capture the real primary observations before cleanup can update root
  // metadata. Failures remain red; diagnostic output is a closed vocabulary.
  const ProbeStep primaryStep = fixture.step;
  const RootReason primaryRoot = fixture.rootReason;
  const IdentityReason primaryIdentity = fixture.rootIdentity;
  const PolicyReason primaryPolicy = fixture.rootPolicy;
  const PolicyReason primaryObject = fixture.objectPolicy;
  bool cleaned = false;
  try {
    cleaned = fixture.cleanup(user);
  } catch (...) {
    cleaned = false;
    fixture.cleanupReason = CleanupReason::Internal;
  }
  if (!cleaned || failure != nullptr) {
    const char* code = cleaned ? failure : "ERR_SYNTHETIC_CLEANUP";
    char diagnostic[1024]{};
    const int written = std::snprintf(
        diagnostic, sizeof(diagnostic),
        "primary=%s step=%s root=%s identity=%s rootPolicy=%s objectPolicy=%s "
        "cleanup=%s cleanupRoot=%s cleanupIdentity=%s cleanupPolicy=%s "
        "link=%s restricted=%s inherited=%s record=%s",
        failure == nullptr ? "OK" : failure, enumName(primaryStep),
        enumName(primaryRoot), enumName(primaryIdentity), enumName(primaryPolicy),
        enumName(primaryObject), enumName(fixture.cleanupReason),
        enumName(fixture.rootReason), enumName(fixture.rootIdentity),
        enumName(fixture.rootPolicy), enumName(fixture.linkRemoval),
        enumName(fixture.restrictedRemoval), enumName(fixture.inheritedRemoval),
        enumName(fixture.recordRemoval));
    if (written <= 0 || static_cast<size_t>(written) >= sizeof(diagnostic)) {
      return fail(env, code, "Fixed private-file diagnostic failed");
    }
    return fail(env, code, diagnostic);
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
