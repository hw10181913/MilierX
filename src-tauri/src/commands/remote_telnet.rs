//! Telnet NVT framing and the options needed by an interactive xterm.
const IAC: u8 = 255;
const DONT: u8 = 254;
const DO: u8 = 253;
const WONT: u8 = 252;
const WILL: u8 = 251;
const SB: u8 = 250;
const SE: u8 = 240;
const ECHO: u8 = 1;
const SGA: u8 = 3;
const TERMINAL_TYPE: u8 = 24;
const NAWS: u8 = 31;

#[derive(Default)]
enum ReadState {
    #[default]
    Data,
    Command,
    Option(u8),
    SubOption,
    SubData { option: u8, first: Option<u8>, escaped: bool },
}

pub(super) struct Telnet {
    state: ReadState,
    remote_echo: bool,
    remote_sga: bool,
    local_sga: bool,
    terminal_type: bool,
    naws: bool,
    cols: u16,
    rows: u16,
    incoming_cr: bool,
    outgoing_cr: bool,
}

impl Telnet {
    pub(super) fn new(cols: u16, rows: u16) -> Self {
        let mut telnet = Self {
            state: ReadState::Data, remote_echo: false, remote_sga: false, local_sga: false,
            terminal_type: false, naws: false, cols, rows, incoming_cr: false, outgoing_cr: false,
        };
        telnet.resize(cols, rows);
        telnet
    }

    pub(super) fn read(&mut self, bytes: &[u8]) -> (Vec<u8>, Vec<u8>) {
        let mut output = Vec::with_capacity(bytes.len());
        let mut reply = Vec::new();
        for &byte in bytes {
            self.state = match std::mem::take(&mut self.state) {
                ReadState::Data if byte == IAC => ReadState::Command,
                ReadState::Data => {
                    self.read_data(byte, &mut output);
                    ReadState::Data
                }
                ReadState::Command => match byte {
                    IAC => {
                        self.read_data(byte, &mut output);
                        ReadState::Data
                    }
                    DO | DONT | WILL | WONT => ReadState::Option(byte),
                    SB => ReadState::SubOption,
                    _ => ReadState::Data,
                },
                ReadState::Option(command) => {
                    self.negotiate(command, byte, &mut reply);
                    ReadState::Data
                }
                ReadState::SubOption => ReadState::SubData { option: byte, first: None, escaped: false },
                ReadState::SubData { option, first, escaped: true } if byte == SE => {
                    if option == TERMINAL_TYPE && self.terminal_type && first == Some(1) {
                        reply.extend([IAC, SB, TERMINAL_TYPE, 0]);
                        reply.extend(b"XTERM-256COLOR");
                        reply.extend([IAC, SE]);
                    }
                    ReadState::Data
                }
                ReadState::SubData { option, first, escaped } => ReadState::SubData {
                    option,
                    first: if byte == IAC && !escaped { first } else { first.or(Some(byte)) },
                    escaped: byte == IAC && !escaped,
                },
            };
        }
        (output, reply)
    }

    fn read_data(&mut self, byte: u8, output: &mut Vec<u8>) {
        if !(self.incoming_cr && byte == 0) {
            output.push(byte);
        }
        self.incoming_cr = byte == b'\r';
    }

    fn negotiate(&mut self, command: u8, option: u8, reply: &mut Vec<u8>) {
        let local = command == DO || command == DONT;
        let enable = command == DO || command == WILL;
        let state = match (local, option) {
            (true, SGA) => Some(&mut self.local_sga),
            (true, TERMINAL_TYPE) => Some(&mut self.terminal_type),
            (true, NAWS) => Some(&mut self.naws),
            (false, ECHO) => Some(&mut self.remote_echo),
            (false, SGA) => Some(&mut self.remote_sga),
            _ => None,
        };
        let response = match (local, enable && state.is_some()) {
            (true, true) => WILL,
            (true, false) => WONT,
            (false, true) => DO,
            (false, false) => DONT,
        };
        if let Some(state) = state {
            if *state != enable {
                *state = enable;
                reply.extend([IAC, response, option]);
                if enable && local && option == NAWS {
                    reply.extend(self.window_size());
                }
            }
        } else if enable {
            reply.extend([IAC, response, option]);
        }
    }

    pub(super) fn write(&mut self, bytes: &[u8]) -> Vec<u8> {
        let mut framed = Vec::with_capacity(bytes.len());
        for &byte in bytes {
            if self.outgoing_cr && byte == b'\n' {
                self.outgoing_cr = false;
                continue;
            }
            self.outgoing_cr = byte == b'\r';
            escape(byte, &mut framed);
            if self.outgoing_cr {
                framed.push(b'\n');
            }
        }
        framed
    }

    pub(super) fn resize(&mut self, cols: u16, rows: u16) -> Vec<u8> {
        self.cols = cols.clamp(2, 1000);
        self.rows = rows.clamp(1, 500);
        self.window_size()
    }

    fn window_size(&self) -> Vec<u8> {
        if !self.naws {
            return Vec::new();
        }
        let mut message = vec![IAC, SB, NAWS];
        for byte in self.cols.to_be_bytes().into_iter().chain(self.rows.to_be_bytes()) {
            escape(byte, &mut message);
        }
        message.extend([IAC, SE]);
        message
    }
}

fn escape(byte: u8, output: &mut Vec<u8>) {
    output.push(byte);
    if byte == IAC {
        output.push(byte);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_partial_commands_and_data_across_packets() {
        let mut telnet = Telnet::new(80, 24);
        assert_eq!(telnet.read(&[b'A', b'\r', IAC]), (b"A\r".to_vec(), vec![]));
        assert_eq!(telnet.read(&[WILL, ECHO, 0, b'B', IAC]), (b"B".to_vec(), vec![IAC, DO, ECHO]));
        assert_eq!(telnet.read(&[IAC, IAC, WILL, ECHO]), (vec![IAC], vec![]));
        assert_eq!(telnet.read(&[IAC, DO, 42]), (vec![], vec![IAC, WONT, 42]));
    }

    #[test]
    fn replies_to_terminal_type_and_window_size_and_honors_disable() {
        let mut telnet = Telnet::new(255, 24);
        assert_eq!(telnet.read(&[IAC, DO, NAWS]).1, [IAC, WILL, NAWS, IAC, SB, NAWS, 0, IAC, IAC, 0, 24, IAC, SE]);
        assert_eq!(telnet.resize(80, 24), [IAC, SB, NAWS, 0, 80, 0, 24, IAC, SE]);
        assert_eq!(telnet.read(&[IAC, DO, TERMINAL_TYPE, IAC, SB, TERMINAL_TYPE, 1, IAC]).1, [IAC, WILL, TERMINAL_TYPE]);
        let response = telnet.read(&[SE]).1;
        assert_eq!(&response[4..response.len() - 2], b"XTERM-256COLOR");
        assert_eq!(telnet.read(&[IAC, DONT, NAWS]).1, [IAC, WONT, NAWS]);
        assert!(telnet.resize(80, 24).is_empty());
    }

    #[test]
    fn escapes_iac_and_normalizes_enter_and_pasted_crlf() {
        let mut telnet = Telnet::new(80, 24);
        assert_eq!(telnet.write(&[b'A', IAC, b'\r']), [b'A', IAC, IAC, b'\r', b'\n']);
        assert_eq!(telnet.write(b"\nB\r\nC"), b"B\r\nC");
    }
}
