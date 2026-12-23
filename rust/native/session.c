// macOS login session state for auto-lock; CoreGraphics reports the screen lock without a run loop.
#include <CoreGraphics/CoreGraphics.h>

// 1 = screen locked, 0 = not locked, -1 = no GUI session (e.g. SSH or before login).
int warden_screen_locked(void) {
    CFDictionaryRef session = CGSessionCopyCurrentDictionary();
    if (session == NULL) return -1;
    CFBooleanRef locked = CFDictionaryGetValue(session, CFSTR("CGSSessionScreenIsLocked"));
    int result = (locked != NULL && CFBooleanGetValue(locked)) ? 1 : 0;
    CFRelease(session);
    return result;
}

#include <IOKit/IOMessage.h>
#include <IOKit/pwr_mgt/IOPMLib.h>
#include <pthread.h>
#include <stdlib.h>

typedef struct {
    io_connect_t root;
    IONotificationPortRef port;
    io_object_t notifier;
    void (*callback)(void *, int);
    void *context;
} WardenPowerMonitor;

// Do not acknowledge forced sleep until Rust has cleared keys and sessions. Keeping the
// transition pending until HasPoweredOn also prevents unlock requests during wake-up.
static void power_event(void *context, io_service_t service, natural_t message, void *argument) {
    (void)service;
    WardenPowerMonitor *monitor = context;
    switch (message) {
        case kIOMessageCanSystemSleep:
            IOAllowPowerChange(monitor->root, (long)argument);
            break;
        case kIOMessageSystemWillSleep:
            monitor->callback(monitor->context, 1);
            IOAllowPowerChange(monitor->root, (long)argument);
            break;
        case kIOMessageSystemHasPoweredOn:
            monitor->callback(monitor->context, 0);
            break;
        default:
            break;
    }
}

static void *power_loop(void *context) {
    WardenPowerMonitor *monitor = context;
    CFRunLoopAddSource(CFRunLoopGetCurrent(),
                      IONotificationPortGetRunLoopSource(monitor->port), kCFRunLoopCommonModes);
    CFRunLoopRun();
    return NULL;
}

// One monitor owns the notification port for the process lifetime. Registration is synchronous
// so the HTTP server cannot accept requests before system notifications are subscribed.
int warden_start_power_monitor(void (*callback)(void *, int), void *context) {
    WardenPowerMonitor *monitor = calloc(1, sizeof(*monitor));
    if (monitor == NULL) return -1;
    monitor->callback = callback;
    monitor->context = context;
    monitor->root = IORegisterForSystemPower(monitor, &monitor->port, power_event, &monitor->notifier);
    if (monitor->root == IO_OBJECT_NULL) {
        if (monitor->port != NULL) IONotificationPortDestroy(monitor->port);
        free(monitor);
        return -2;
    }
    pthread_t thread;
    int result = pthread_create(&thread, NULL, power_loop, monitor);
    if (result != 0) {
        IODeregisterForSystemPower(&monitor->notifier);
        IOServiceClose(monitor->root);
        IONotificationPortDestroy(monitor->port);
        free(monitor);
        return result;
    }
    pthread_detach(thread);
    return 0;
}
