"""Disposable loopback SSH/SFTP fixture; never loads existing user credentials."""
import os
import pathlib
import socket
import stat
import threading
import time
import paramiko

ROOT = pathlib.Path(__file__).resolve().parents[1] / ".cache/ssh-fixture"
FILES = ROOT / "files"
FILES.mkdir(parents=True, exist_ok=True)
(FILES / "中文文件.txt").write_text("MilierX 文件传输测试\n", encoding="utf-8")
KEY = paramiko.RSAKey.generate(2048)
KEY.write_private_key_file(str(ROOT / "test-key.pem"))
HOST_KEY = paramiko.RSAKey.generate(2048)
ROTATED_HOST_KEY = paramiko.RSAKey.generate(2048)


class Sftp(paramiko.SFTPServerInterface):
    def path(self, value):
        path = (FILES / value.lstrip("/")).resolve()
        if not path.is_relative_to(FILES.resolve()):
            raise PermissionError("Fixture root only")
        return path

    def canonicalize(self, path):
        return "/" + str(self.path(path).relative_to(FILES)).replace("\\", "/").replace(".", "", 1) if path in (".", "") else "/" + str(self.path(path).relative_to(FILES)).replace("\\", "/")

    def list_folder(self, path):
        try:
            entries = []
            for file in self.path(path).iterdir():
                value = paramiko.SFTPAttributes.from_stat(file.stat())
                value.filename = file.name
                entries.append(value)
            return entries
        except OSError as error:
            return paramiko.SFTPServer.convert_errno(error.errno)

    def stat(self, path):
        try:
            return paramiko.SFTPAttributes.from_stat(self.path(path).stat())
        except OSError as error:
            return paramiko.SFTPServer.convert_errno(error.errno)

    lstat = stat

    def open(self, path, flags, attr):
        try:
            local = self.path(path)
            descriptor = os.open(local, flags | getattr(os, "O_BINARY", 0), 0o600)
            mode = "r+b" if flags & os.O_RDWR else "wb" if flags & os.O_WRONLY else "rb"
            stream = os.fdopen(descriptor, mode)
            handle = paramiko.SFTPHandle(flags)
            if flags & (os.O_WRONLY | os.O_RDWR):
                handle.writefile = stream
            if not flags & os.O_WRONLY:
                handle.readfile = stream
            return handle
        except OSError as error:
            return paramiko.SFTPServer.convert_errno(error.errno)

    def remove(self, path):
        try:
            self.path(path).unlink()
            return paramiko.SFTP_OK
        except OSError as error:
            return paramiko.SFTPServer.convert_errno(error.errno)

    def mkdir(self, path, attr):
        try:
            self.path(path).mkdir()
            return paramiko.SFTP_OK
        except OSError as error:
            return paramiko.SFTPServer.convert_errno(error.errno)

    def rmdir(self, path):
        try:
            self.path(path).rmdir()
            return paramiko.SFTP_OK
        except OSError as error:
            return paramiko.SFTPServer.convert_errno(error.errno)

    def rename(self, old, new):
        try:
            source, target = self.path(old), self.path(new)
            if target.exists():
                return paramiko.SFTP_FAILURE
            source.rename(target)
            return paramiko.SFTP_OK
        except OSError as error:
            return paramiko.SFTPServer.convert_errno(error.errno)

    def posix_rename(self, old, new):
        try:
            os.replace(self.path(old), self.path(new))
            return paramiko.SFTP_OK
        except OSError as error:
            return paramiko.SFTPServer.convert_errno(error.errno)


class Server(paramiko.ServerInterface):
    def get_allowed_auths(self, username):
        return "password,publickey"

    def check_auth_password(self, username, password):
        return paramiko.AUTH_SUCCESSFUL if username == "milierx-test" and password == "local-test-only" else paramiko.AUTH_FAILED

    def check_auth_publickey(self, username, key):
        return paramiko.AUTH_SUCCESSFUL if username == "milierx-test" and key == KEY else paramiko.AUTH_FAILED

    def check_channel_request(self, kind, channel_id):
        return paramiko.OPEN_SUCCEEDED if kind == "session" else paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def check_channel_pty_request(self, channel, term, width, height, pixelwidth, pixelheight, modes):
        return True

    def check_channel_window_change_request(self, channel, width, height, pixelwidth, pixelheight):
        return True

    def check_channel_shell_request(self, channel):
        def echo():
            time.sleep(0.05)
            try:
                channel.sendall("\x1b[32mMilierX SSH 中文就绪\x1b[0m\r\n$ ".encode())
                while not channel.closed:
                    data = channel.recv(32768)
                    if not data:
                        break
                    channel.sendall(data)
                    if b"exit" in data:
                        channel.send_exit_status(0)
                        channel.close()
                        break
            except (OSError, EOFError):
                pass
        threading.Thread(target=echo, daemon=True).start()
        return True


def accept(client):
    transport = paramiko.Transport(client)
    transport.add_server_key(ROTATED_HOST_KEY if (ROOT / "rotate-host-key").exists() else HOST_KEY)
    transport.set_subsystem_handler("sftp", paramiko.SFTPServer, Sftp)
    try:
        transport.start_server(server=Server())
        while transport.is_active():
            time.sleep(0.1)
    except (EOFError, OSError, paramiko.SSHException):
        pass
    finally:
        transport.close()


listener = socket.socket()
listener.bind(("127.0.0.1", 0))
listener.listen(16)
port = listener.getsockname()[1]
(ROOT / "port.txt").write_text(str(port))
print(f"MilierX disposable SSH/SFTP fixture: 127.0.0.1:{port}", flush=True)
while True:
    client, _ = listener.accept()
    threading.Thread(target=accept, args=(client,), daemon=True).start()
