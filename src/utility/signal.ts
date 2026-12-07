/**
 * A connection to a `Signal`. Call `Disconnect()` to stop listening.
 */
export class SignalConnection<T extends Callback = Callback> {
	public Connected = true;

	constructor(
		private readonly signal: Signal<T>,
		public readonly callback: T,
	) {}

	public Disconnect(): void {
		if (!this.Connected) return;
		this.Connected = false;
		this.signal.remove(this);
	}
}

/**
 * A lightweight signal written in plain Luau: no BindableEvent, no Instance, no serialization of arguments,
 * so tables and Roblox values arrive as-is. Listeners run in their own threads, so one that errors or yields
 * can't stop the others.
 */
export class Signal<T extends Callback = Callback> {
	private connections: SignalConnection<T>[] = [];

	public Connect(callback: T): SignalConnection<T> {
		const connection = new SignalConnection(this, callback);
		this.connections.push(connection);
		return connection;
	}

	public Once(callback: T): SignalConnection<T> {
		const connection: SignalConnection<T> = this.Connect(<T>((...args: unknown[]) => {
			connection.Disconnect();
			callback(...args);
		}));
		return connection;
	}

	public Fire(...args: Parameters<T>): void {
		if (this.connections.size() === 0) return;
		const values = <unknown[]>(<unknown>args);
		for (const connection of [...this.connections])
			if (connection.Connected) task.spawn(<(...values: unknown[]) => void>connection.callback, ...values);
	}

	public DisconnectAll(): void {
		for (const connection of this.connections) connection.Connected = false;
		this.connections = [];
	}

	public Destroy(): void {
		this.DisconnectAll();
	}

	/** @hidden */
	public remove(connection: SignalConnection<T>): void {
		const index = this.connections.indexOf(connection);
		if (index !== -1) this.connections.remove(index);
	}
}
