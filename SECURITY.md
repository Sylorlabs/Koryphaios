# Security policy

## Reporting a vulnerability

Please do not describe a vulnerability in a public issue, discussion or pull request.

Report it privately through GitHub: open the repository's **Security** tab and choose
**Report a vulnerability**. If that option is not shown, open an issue that asks for a
private contact and includes no technical details.

Include the version or commit, your operating system, the steps to reproduce, and what
an attacker would gain. Remove API keys, tokens and private chat content from anything
you attach.

## Supported versions

Fixes are made against `master` and ship in the next release. Older releases are not
patched separately.

## What to know about the trust model

- Koryphaios runs agents that can read files, edit them and execute commands. The
  permission preset decides what needs your approval. The **YOLO** preset removes
  approval prompts, and Plan mode does not make a chat read-only.
- Kernel sandboxing depends on the platform. See the [README](./README.md) for what is
  enforced where.
- Direct API credentials are stored in `.koryphaios/credentials.json` with owner-only
  file permissions. That file is plaintext.
- Prompts, attachments and tool context sent to a remote provider leave your machine
  under that provider's terms.
