/** A request a rule of the board refuses. The message says what would make it succeed. */
export class Refused extends Error {
  constructor(message) {
    super(message);
    this.name = 'Refused';
  }
}
