export function greet(name) {
  return format(name);
}
const formatter = (value) => value.trim();
class Greeter {
  say(message) {
    return greet(message);
  }
}
