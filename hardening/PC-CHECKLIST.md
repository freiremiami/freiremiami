# PC checklist (Windows)

- [ ] Run `audit-pc.ps1` in an Administrator PowerShell with no options. Read the report.
- [ ] Re-run with `-Apply` to fix the safe items (firewall, Defender real-time, SMBv1)
- [ ] Windows Update: Settings > Windows Update > "You're up to date". Turn on automatic updates.
- [ ] Disk encryption: BitLocker (or Device encryption) ON, recovery key stored offline, not on this PC
- [ ] Daily-use account is a standard user, not an administrator. Use a separate admin account only to install things
- [ ] Password manager for every account, with a long unique master password
- [ ] Two-factor (MFA) on email, GitHub, your server/hosting account, and your domain. Use an authenticator app or a security key, not SMS
- [ ] Browser and extensions updated. Remove extensions you don't use
- [ ] Don't run downloaded files you can't trust. Check them with Defender first
- [ ] Remote Desktop OFF unless needed (and then only through a VPN)
- [ ] Your SSH private key for the server: protected with a passphrase, never emailed or put in cloud sync folders
- [ ] Backups: files copied to an external drive that is disconnected afterwards
- [ ] Lock the screen when you leave; short auto-lock

If the PC is used to manage the server, it is the most valuable target: whoever controls it controls the server.
