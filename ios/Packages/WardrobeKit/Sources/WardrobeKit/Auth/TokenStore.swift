import Foundation
import SharedOIDC

/// Keeps rotation and Keychain persistence at the app boundary.
actor TokenStore: TokenProvider {
	private let client: any WardrobeOIDC
	private let keychain: any KeychainStorage
	private let onSessionEnded: @MainActor @Sendable () -> Void
	private var tokens: OIDCCredentials?
	private var generation = 0
	private var refreshTask: Task<OIDCCredentials, any Error>?

	init(
		client: any WardrobeOIDC,
		keychain: any KeychainStorage,
		onSessionEnded: @escaping @MainActor @Sendable () -> Void = {}
	) {
		self.client = client
		self.keychain = keychain
		self.onSessionEnded = onSessionEnded
	}

	func validToken() async throws -> String {
		guard let current = tokens else { throw APIError.signedOut }
		if current.expiresAt.timeIntervalSinceNow < 300,
		   current.refreshToken != nil || current.expiresAt <= .now {
			return try await refresh().accessToken
		}
		return current.accessToken
	}

	func refreshAfterRejection(of rejected: String) async throws -> String {
		guard let current = tokens else { throw APIError.signedOut }
		if current.accessToken != rejected { return current.accessToken }
		return try await refresh().accessToken
	}

	func refresh() async throws -> OIDCCredentials {
		if let refreshTask { return try await refreshTask.value }
		guard let current = tokens, current.refreshToken != nil else {
			try? clear()
			await onSessionEnded()
			throw APIError.signedOut
		}

		let startedAt = generation
		let task = Task { try await executeRefresh(current, generation: startedAt) }
		refreshTask = task
		defer {
			if generation == startedAt { refreshTask = nil }
		}
		return try await task.value
	}

	private func executeRefresh(_ current: OIDCCredentials, generation startedAt: Int) async throws -> OIDCCredentials {
		do {
			let refreshed = try await client.refresh(current)
			guard generation == startedAt else { throw CancellationError() }
			// Keep the rotated refresh token in memory even if persistence fails.
			tokens = refreshed
			try keychain.saveTokens(refreshed)
			return refreshed
		} catch OIDCError.invalidGrant {
			guard generation == startedAt else { throw CancellationError() }
			try? clear()
			await onSessionEnded()
			throw APIError.signedOut
		}
	}

	func restoreFromKeychain() throws -> OIDCCredentials? {
		let stored = try keychain.readTokens()
		tokens = stored
		return stored
	}

	func setTokens(_ credentials: OIDCCredentials) throws {
		try keychain.saveTokens(credentials)
		invalidateRefresh()
		tokens = credentials
	}

	func clear() throws {
		invalidateRefresh()
		tokens = nil
		try keychain.clearTokens()
	}

	func takeForSignOut() -> OIDCCredentials? {
		let current = tokens
		try? clear()
		return current
	}

	private func invalidateRefresh() {
		generation += 1
		refreshTask?.cancel()
		refreshTask = nil
	}
}
