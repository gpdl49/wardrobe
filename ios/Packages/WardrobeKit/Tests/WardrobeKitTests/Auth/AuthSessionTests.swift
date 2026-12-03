import Foundation
import SharedOIDC
import Testing
@testable import WardrobeKit

@MainActor
@Suite struct AuthSessionTests {
	private let config = AppConfig(
		baseURL: URL(string: "https://wardrobe.vidur.xyz")!,
		issuer: URL(string: "https://issuer.example.test")!,
		clientID: "wardrobe-ios"
	)

	@Test func usesSeparateOriginsAndProjectAudience() {
		#expect(config.baseURL.host() == "wardrobe.vidur.xyz")
		#expect(config.apiBaseURL.host() == "wardrobe-api.vidur.xyz")
		#expect(config.scopes == ["openid", "email", "profile", "offline_access", "urn:zitadel:iam:org:project:id:382791829931688161:aud"])
		#expect(LiveKeychainStorage().service == "xyz.vidur.wardrobe.auth.native-api")
	}

	@Test func signInStoresAccessTokenAndUsesVerifiedSubject() async throws {
		let profile = Data(#"{"sub":"fixture-sub","email":"member@example.test","preferred_username":"member","groups":["wardrobe-admin"]}"#.utf8)
		let idToken = "header.\(profile.base64EncodedString()).signature"
		let client = FixtureOIDC(signIn: .success(credentials(idToken: idToken)))
		let keychain = InMemoryKeychainStorage()
		let session = AuthSession(config: config, presenter: TestBrowser(), keychain: keychain, client: client)
		await session.restore()
		#expect(session.state == .signedOut)
		await session.signIn()
		#expect(session.claims?.sub == "fixture-sub")
		#expect(session.claims?.email == "member@example.test")
		#expect(session.claims?.groups == [])
		#expect(try await session.tokens.validToken() == "access")
		#expect(try keychain.readTokens()?.idToken == idToken)

		await session.signOut()
		#expect(session.state == .signedOut)
		#expect(await client.revoked == ["refresh"])
		#expect(await client.logoutIDToken == idToken)
		#expect(try keychain.readTokens() == nil)
	}

	@Test func userCancellationLeavesSignInScreenQuiet() async {
		let client = FixtureOIDC(signIn: .failure(.cancelled))
		let session = AuthSession(config: config, presenter: TestBrowser(), keychain: InMemoryKeychainStorage(), client: client)
		await session.restore()
		await session.signIn()
		#expect(session.state == .signedOut)
		#expect(session.lastError == nil)
	}

	@Test func restoreUsesReplacementCredentialsWithoutIDToken() async throws {
		let client = FixtureOIDC { _ in credentials(accessToken: "refreshed", refreshToken: "rotated") }
		let keychain = InMemoryKeychainStorage(initialTokens: credentials(expiresAt: .distantPast))
		let session = AuthSession(config: config, presenter: TestBrowser(), keychain: keychain, client: client)
		await session.restore()
		#expect(session.claims?.sub == "fixture-sub")
		#expect(try await session.tokens.validToken() == "refreshed")
		#expect(try keychain.readTokens()?.refreshToken == "rotated")
	}

	@Test func restoreRetainsSessionDuringIssuerOutage() async throws {
		let client = FixtureOIDC { _ in throw OIDCError.providerUnavailable }
		let keychain = InMemoryKeychainStorage(initialTokens: credentials(expiresAt: .distantPast))
		let session = AuthSession(config: config, presenter: TestBrowser(), keychain: keychain, client: client)
		await session.restore()
		#expect(session.claims?.sub == "fixture-sub")
		#expect(try keychain.readTokens()?.refreshToken == "refresh")
	}

	@Test func restoreEndsSessionOnInvalidGrant() async throws {
		let client = FixtureOIDC { _ in throw OIDCError.invalidGrant }
		let keychain = InMemoryKeychainStorage(initialTokens: credentials(expiresAt: .distantPast))
		let session = AuthSession(config: config, presenter: TestBrowser(), keychain: keychain, client: client)
		await session.restore()
		#expect(session.state == .signedOut)
		#expect(try keychain.readTokens() == nil)
	}

	@Test func backgroundRefreshEndsSessionOnInvalidGrant() async throws {
		let client = FixtureOIDC { _ in throw OIDCError.invalidGrant }
		let keychain = InMemoryKeychainStorage(initialTokens: credentials(expiresAt: .now.addingTimeInterval(60)))
		let session = AuthSession(config: config, presenter: TestBrowser(), keychain: keychain, client: client)
		await session.restore()
		#expect(session.claims?.sub == "fixture-sub")
		await #expect(throws: APIError.signedOut) { try await session.tokens.validToken() }
		#expect(session.state == .signedOut)
		#expect(try keychain.readTokens() == nil)
	}
}
