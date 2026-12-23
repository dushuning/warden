#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <LocalAuthentication/LocalAuthentication.h>

static const int WardenAuthenticationTimeoutSeconds = 120;

static NSMutableDictionary *query(const char *account) {
    return [@{(__bridge id)kSecClass:(__bridge id)kSecClassGenericPassword,
              (__bridge id)kSecAttrService:@"dev.local.warden.master-password",
              (__bridge id)kSecAttrAccount:[NSString stringWithUTF8String:account]} mutableCopy];
}
// Never trust a remembered Keychain ACL as proof of user presence: every read requires fresh OS authentication.
int warden_keychain(const char *account, int action, const unsigned char *input, size_t length, unsigned char **output, size_t *out_length) {
    @autoreleasepool {
        NSMutableDictionary *q = query(account);
        LAContext *silent = [LAContext new];
        silent.interactionNotAllowed = YES;
        q[(__bridge id)kSecUseAuthenticationContext] = silent;
        if (action == 0) {
            q[(__bridge id)kSecReturnAttributes] = @YES;
            return (int)SecItemCopyMatching((__bridge CFDictionaryRef)q, NULL);
        }
        if (action == 1) {
            NSData *data = [NSData dataWithBytes:input length:length];
            NSDictionary *attrs = @{(__bridge id)kSecValueData:data};
            OSStatus status = SecItemUpdate((__bridge CFDictionaryRef)q, (__bridge CFDictionaryRef)attrs);
            if (status == errSecItemNotFound) {
                [q removeObjectForKey:(__bridge id)kSecUseAuthenticationContext];
                q[(__bridge id)kSecValueData] = data;
                q[(__bridge id)kSecAttrLabel] = @"Warden 主密码";
                q[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleWhenUnlockedThisDeviceOnly;
                status = SecItemAdd((__bridge CFDictionaryRef)q, NULL);
            }
            return (int)status;
        }
        if (action == 3) return (int)SecItemDelete((__bridge CFDictionaryRef)q);
        LAContext *context = [LAContext new];
        context.touchIDAuthenticationAllowableReuseDuration = 0;
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        __block BOOL accepted = NO;
        [context evaluatePolicy:LAPolicyDeviceOwnerAuthentication localizedReason:@"解锁 Warden 保险箱" reply:^(BOOL success, NSError *error) {
            (void)error;
            accepted = success;
            dispatch_semaphore_signal(done);
        }];
        if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, WardenAuthenticationTimeoutSeconds * NSEC_PER_SEC)) != 0) {
            [context invalidate];
            return (int)errSecUserCanceled;
        }
        if (!accepted) return (int)errSecUserCanceled;
        [q removeObjectForKey:(__bridge id)kSecUseAuthenticationContext];
        context.localizedReason = @"读取 Warden 主密码";
        q[(__bridge id)kSecUseAuthenticationContext] = context;
        q[(__bridge id)kSecReturnData] = @YES;
        CFTypeRef result = NULL;
        OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)q, &result);
        if (status != errSecSuccess) return (int)status;
        NSData *data = CFBridgingRelease(result);
        *out_length = data.length;
        *output = malloc(data.length);
        if (!*output) return (int)errSecAllocate;
        memcpy(*output, data.bytes, data.length);
        return 0;
    }
}
