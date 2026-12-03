import Foundation
import SharedOIDC
import Testing
@testable import WardrobeKit

@Suite struct TokenStoreTests {
	@Test func singleFlightUsesAccessTokenAndPersistsRotation() async throws {
		let client = FixtureOIDC { original in
			#expect(original.refreshToken == "refresh")
			try await Task.sleep(for: .milliseconds(30))
			return credentials(accessToken: "replacement", refreshToken: "rotated")
		}
		let keychain = InMemoryKeychainStorage(initialTokens: credentials(expiresAt: .distantPast))
		let store = TokenStore(client: client, keychain: keychain)
		_ = try await store.restoreFromKeychain()

		async let first = store.validToken()
		async let second = store.refreshAfterRejection(of: "access")
		let results = try await [first, second]
		#expect(results == ["replacement", "replacement"])
		#expect(try await store.refreshAfterRejection(of: "access") == "replacement")
		#expect(await client.refreshCount == 1)
		#expect(try keychain.readTokens()?.refreshToken == "rotated")
	}

	@Test func refreshOutagePreservesStoredCredentials() async throws {
		let client = FixtureOIDC { _ in throw OIDCError.providerUnavailable }
		let keychain = InMemoryKeychainStorage(initialTokens: credentials())
		let store = TokenStore(client: client, keychain: keychain)
		_ = try await store.restoreFromKeychain()
		await #expect(throws: OIDCError.providerUnavailable) {
			try await store.refreshAfterRejection(of: "access")
		}
		#expect(try keychain.readTokens()?.accessToken == "access")
	}

	@Test func clearingSessionDiscardsInFlightRefresh() async throws {
		let refresh = RefreshGate()
		let client = FixtureOIDC { _ in await refresh.wait() }
		let keychain = InMemoryKeychainStorage(initialTokens: credentials(expiresAt: .distantPast))
		let store = TokenStore(client: client, keychain: keychain)
		_ = try await store.restoreFromKeychain()
		async let inFlight = store.validToken()
		await refresh.waitForStart()
		try await store.clear()
		await refresh.finish()
		do {
			_ = try await inFlight
			Issue.record("Expected the in-flight refresh to be cancelled")
		} catch is CancellationError {
			// The old session cannot restore credentials after clear().
		}
		#expect(try keychain.readTokens() == nil)
	}
}

private actor RefreshGate {
	private var inflight: CheckedContinuation<OIDCCredentials, Never>?
	private var started: CheckedContinuation<Void, Never>?

	func wait() async -> OIDCCredentials {
		await withCheckedContinuation { continuation in
			inflight = continuation
			started?.resume()
			started = nil
		}
	}

	func waitForStart() async {
		if inflight != nil { return }
		await withCheckedContinuation { started = $0 }
	}

	func finish() {
		inflight?.resume(returning: credentials(accessToken: "late", refreshToken: "rotated"))
		inflight = nil
	}
}
