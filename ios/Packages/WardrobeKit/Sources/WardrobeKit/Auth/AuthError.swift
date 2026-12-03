import Foundation
import Security

/// Errors from Keychain operations.
public struct KeychainError: Error, Hashable, Sendable, LocalizedError {
	public var status: OSStatus
	public init(status: OSStatus) { self.status = status }
	public var errorDescription: String? {
		if let msg = SecCopyErrorMessageString(status, nil) as String? {
			return "Keychain error \(status): \(msg)"
		}
		return "Keychain error: \(status)"
	}
}
