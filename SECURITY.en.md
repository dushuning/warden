# Reporting security issues

[中文](SECURITY.md) | **English**

Warden is a tool that keeps credentials. Please do not describe the details of a security issue in a public issue.

## How to report

Please use GitHub's private vulnerability reporting: **Security → Report a vulnerability** on the repository page.

Please describe as far as you can:

- The affected version and platform
- Steps to reproduce, or a request that shows the problem
- The impact as you see it: what can be obtained, what can be bypassed

Do not attach real passwords, private keys or tokens to the report.

## What counts as a security issue

- The AI (the party holding a token) obtains credentials: a password, a private key, or the token text
- Bypassing read-only protection, command restrictions, table and column restrictions, or approval for writes
- Credentials appearing in logs, audit records or error messages
- Being able to access the gateway's API without a token or an admin session
- An operation being executed without an audit record

## Known boundaries that are not vulnerabilities

The README section "What it protects against, and what it does not" lists the boundaries that are there by design, for example: Warden is not a sandbox and cannot protect against an attacker who already controls this machine; the audit database is not tamper-proof; SSH command restrictions are checks made on the text of the command. These are known limits. Discussion of how to improve them is welcome, but they are not handled as vulnerabilities.
