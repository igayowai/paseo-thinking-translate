// Standard WHATWG URL properties available across React Native and Web runtimes
// that are omitted from react-native's minimal URL interface stub.
interface URL {
  hash: string;
  host: string;
  hostname: string;
  readonly origin: string;
  password: string;
  pathname: string;
  port: string;
  protocol: string;
  search: string;
  username: string;
}
